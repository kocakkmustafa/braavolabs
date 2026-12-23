/**
 * OTO-09 b / ENT-07 c / KOD-13 b — provider-native webhook signatures on POST /hooks.
 *
 * Read only while the OTO-09 trigger origin gate (TRIGGER_ORIGIN_GATE) is on and only when the
 * delivery carries no X-Webhook-Signature. With the gate off a native header is ignored and the
 * delivery is refused exactly as before (401, missing X-Webhook-Signature).
 *
 *  provider  header                                          signed bytes      time in signature
 *  github    X-Hub-Signature-256: sha256=<hex>               raw body          no
 *  shopify   X-Shopify-Hmac-Sha256: <base64>                 raw body          no
 *  stripe    Stripe-Signature: t=<s>,v1=<hex>[,v1=...]       "<t>." + body     yes
 *  sendgrid  X-Twilio-Email-Event-Webhook-Signature (ECDSA)  timestamp + body  yes
 * OTO-09 w (each rule from the provider's own page, read 2026-12-23; see trigger-origin.md):
 *  slack     X-Slack-Signature: v0=<hex>                     "v0:<t>:" + body  yes
 *  calendly  Calendly-Webhook-Signature: t=<s>,v1=<hex>      "<t>." + body     yes
 *  mailchimp X-Mailchimp-Signature: t=<s>,v1=<hex>           "<t>." + body     yes
 *  hubspot   X-HubSpot-Signature-v3: <base64>                POST + URL + body + <t ms>  yes
 *            X-HubSpot-Signature: <hex>, version v1          SHA-256(secret + body)      no
 *  jira      X-Hub-Signature: sha256=<hex>                   raw body          no
 *  intercom  X-Hub-Signature: sha1=<hex>                     raw body          no
 *  typeform  Typeform-Signature: sha256=<base64>             raw body          no
 *  twilio    X-Twilio-Signature: <base64>, HMAC-SHA1         URL + sorted form fields    no time at all
 *
 * Credentials:
 *  - GitHub lets the owner choose the secret, so it uses the two we already have: the company's
 *    `github` intake grant (proves the source, ENT-07) or the company webhookSecret (same reach
 *    as our own signature scheme).
 *  - The other providers issue the credential (or let the owner choose it in their console). An admin
 *    stores it per company, sealed (AES-256-GCM, bound to tenant + company + provider), in
 *    `webhook_credentials` or, with WEBHOOK_CREDENTIAL_STORE off, in Company.config.providerSignatures.
 *    It starts only pipelines of that provider (decideProvider). Stripe issues one secret per
 *    endpoint and a hook URL carries one event, so a Stripe credential can be stored per event.
 *
 * Replay: a signature that covers a time is accepted for 5 minutes. One that does not (GitHub,
 * Shopify) is accepted only while a time the provider wrote INSIDE the signed body is at most
 * NATIVE_WINDOW_MS old, and the router's replay marker outlives that window, so a captured
 * delivery is refused by one of the two at any later moment (as long as Redis keeps the marker).
 * Twilio signs no time and sends none: there the run ids derived from MessageSid (delivery-run.ts) are
 * what stops a second start, for as long as the run is kept.
 */
import crypto from "crypto";
import type { IncomingHttpHeaders } from "http";
import { activeSourceSecret, decideIntake, intakeSourcesOf, isIntakeSourceId, type IntakeRefusal, type IntakeSourceId } from "./intake-source";
import { openSealed, seal } from "./sealed-value";
import { getWebhookTemplateById } from "./templates";
import { canonicalEvent } from "./trigger-origin";

export const STORED_PROVIDERS = [
  "stripe", "shopify", "sendgrid", "slack", "twilio", "jira", "hubspot", "intercom", "typeform", "calendly", "mailchimp",
] as const;
export type StoredProvider = (typeof STORED_PROVIDERS)[number];
export type SignatureProvider = "github" | StoredProvider;
export const isStoredProvider = (v: unknown): v is StoredProvider =>
  typeof v === "string" && (STORED_PROVIDERS as readonly string[]).includes(v);

export const SIGNATURE_HEADERS: Record<SignatureProvider, string> = {
  github: "X-Hub-Signature-256",
  stripe: "Stripe-Signature",
  shopify: "X-Shopify-Hmac-Sha256",
  sendgrid: "X-Twilio-Email-Event-Webhook-Signature",
  slack: "X-Slack-Signature",
  twilio: "X-Twilio-Signature",
  jira: "X-Hub-Signature",
  hubspot: "X-HubSpot-Signature-v3",
  intercom: "X-Hub-Signature",
  typeform: "Typeform-Signature",
  calendly: "Calendly-Webhook-Signature",
  mailchimp: "X-Mailchimp-Signature",
};
/** An inbound mail that SendGrid's Inbound Parse posts (email-origin.ts); its key has a slot of its own. */
export const INBOUND_MAIL_EVENT = "email.received";
const SENDGRID_TIMESTAMP = "x-twilio-email-event-webhook-timestamp";

/** Tolerance for signatures that cover a timestamp (Stripe's own default). */
export const SIGNED_TIME_TOLERANCE_MS = 5 * 60 * 1000;
/** Oldest signed payload time accepted from GitHub and Shopify (GitHub redelivers for 3 days). */
export const NATIVE_WINDOW_MS = 72 * 60 * 60 * 1000;
/** The replay marker must outlive the window plus the clock skew allowed ahead. */
export const NATIVE_REPLAY_TTL_S = (NATIVE_WINDOW_MS + 2 * SIGNED_TIME_TOLERANCE_MS) / 1000;

export type NativeSignature =
  | { provider: "github" | "shopify"; mac: Buffer }
  | { provider: "stripe"; macs: Buffer[]; timestamp: string }
  | { provider: "sendgrid"; signature: Buffer; timestamp: string }
  | {
      provider: OtherProvider;
      mac: Buffer;
      /** The digests this provider may have sent for a body. */
      expected: (credential: string, rawBody: Buffer) => Buffer[];
      /** Only when the signature covers a time. */
      signedAtMs?: number;
    };
type OtherProvider = Exclude<StoredProvider, "stripe" | "shopify" | "sendgrid">;

const HEX64 = /^[a-f0-9]{64}$/i;
const SECONDS = /^\d{9,11}$/;

/** The providers whose signature header is there. GitHub sends its older X-Hub-Signature next to the -256 one. */
function presentProviders(headers: IncomingHttpHeaders): SignatureProvider[] {
  const there = (name: string) => headers[name.toLowerCase()] !== undefined;
  const found = (Object.keys(SIGNATURE_HEADERS) as SignatureProvider[])
    .filter((p) => p !== "jira" && p !== "intercom" && p !== "hubspot" && there(SIGNATURE_HEADERS[p]));
  if (there(SIGNATURE_HEADERS.hubspot) || there("x-hubspot-signature")) found.push("hubspot");
  const hub = headers["x-hub-signature"];
  if (hub !== undefined && !found.includes("github")) found.push(typeof hub === "string" && hub.startsWith("sha1=") ? "intercom" : "jira");
  return found;
}

const hmac = (hash: "sha1" | "sha256", key: string, ...parts: Array<string | Buffer>): Buffer => {
  const h = crypto.createHmac(hash, key);
  for (const part of parts) h.update(part);
  return h.digest();
};
const fromHex = (v: string | undefined, bytes: number) =>
  v !== undefined && v.length === bytes * 2 && /^[a-f0-9]+$/i.test(v) ? Buffer.from(v, "hex") : undefined;
function fromBase64(v: string | undefined, bytes: number): Buffer | undefined {
  if (v === undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return undefined;
  const b = Buffer.from(v, "base64");
  return b.length === bytes ? b : undefined;
}
const after = (v: string, prefix: string) => (v.startsWith(prefix) ? v.slice(prefix.length) : undefined);
const isJson = (headers: IncomingHttpHeaders) => /^application\/(?:[a-z.+-]*\+)?json\b/i.test(headers["content-type"] ?? "");

/** Twilio: the full URL, then every form field sorted by name with its value; a JSON body is covered by `bodySHA256` in the URL. */
function twilioDigests(key: string, url: string, json: boolean, rawBody: Buffer): Buffer[] {
  let fields = "";
  if (json) {
    const claimed = new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("bodySHA256");
    if (claimed?.toLowerCase() !== crypto.createHash("sha256").update(rawBody).digest("hex")) return [];
  } else {
    const form = new URLSearchParams(rawBody.toString("utf8"));
    for (const name of [...new Set(form.keys())].sort()) for (const value of [...new Set(form.getAll(name))].sort()) fields += name + value;
  }
  // Twilio's own library accepts the URL with and without the standard port.
  return [url, url.replace(/^(https:\/\/[^/:]+)(?=\/)/, "$1:443")].map((u) => hmac("sha1", key, u + fields));
}

/** HubSpot decodes these escapes in the query before it signs. */
const hubspotUrl = (url: string) => {
  const cut = url.indexOf("?");
  return cut === -1 ? url : url.slice(0, cut) + url.slice(cut).replace(/%(?:3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi, (e) => decodeURIComponent(e));
};

function readOther(provider: OtherProvider, value: string, headers: IncomingHttpHeaders, url: string): NativeSignature | "invalid" {
  const plain = (hash: "sha1" | "sha256", mac: Buffer | undefined): NativeSignature | "invalid" =>
    mac ? { provider, mac, expected: (key, body) => [hmac(hash, key, body)] } : "invalid";
  switch (provider) {
    case "jira": return plain("sha256", fromHex(after(value, "sha256="), 32));
    case "intercom": return plain("sha1", fromHex(after(value, "sha1="), 20));
    case "typeform": return plain("sha256", fromBase64(after(value, "sha256="), 32));
    case "slack": {
      const t = headers["x-slack-request-timestamp"];
      const mac = fromHex(after(value, "v0="), 32);
      if (!mac || typeof t !== "string" || !SECONDS.test(t)) return "invalid";
      return { provider, mac, signedAtMs: Number(t) * 1000, expected: (key, body) => [hmac("sha256", key, `v0:${t}:`, body)] };
    }
    case "calendly":
    case "mailchimp": {
      const m = /^t=(\d{9,11}),\s*v1=([a-f0-9]{64})$/i.exec(value);
      if (!m) return "invalid";
      return { provider, mac: Buffer.from(m[2], "hex"), signedAtMs: Number(m[1]) * 1000, expected: (key, body) => [hmac("sha256", key, `${m[1]}.`, body)] };
    }
    case "twilio": {
      // An account that signs with the newer shared keys says so in this header; that form is not supported.
      const mac = headers["x-twilio-webhooks-signature-settings"] === undefined ? fromBase64(value, 20) : undefined;
      const json = isJson(headers);
      return mac ? { provider, mac, expected: (key, body) => twilioDigests(key, url, json, body) } : "invalid";
    }
    case "hubspot": {
      if (headers["x-hubspot-signature-v3"] !== undefined) {
        const t = headers["x-hubspot-request-timestamp"];
        const mac = fromBase64(value, 32);
        if (!mac || typeof t !== "string" || !/^\d{12,14}$/.test(t)) return "invalid";
        return { provider, mac, signedAtMs: Number(t), expected: (key, body) => [hmac("sha256", key, `POST${hubspotUrl(url)}`, body, t)] };
      }
      const mac = headers["x-hubspot-signature-version"] === "v1" ? fromHex(value, 32) : undefined;
      return mac ? { provider, mac, expected: (key, body) => [crypto.createHash("sha256").update(key).update(body).digest()] } : "invalid";
    }
  }
}

/**
 * The native signature of a delivery: null when no native header is present, "invalid" when more
 * than one provider is claimed or the header is malformed (the router answers 401). `url` is the
 * public address the provider called (Twilio and HubSpot sign it).
 */
export function readNativeSignature(headers: IncomingHttpHeaders, url = ""): NativeSignature | "invalid" | null {
  const present = presentProviders(headers);
  if (present.length === 0) return null;
  if (present.length > 1) return "invalid";
  const [provider] = present;
  const value = headers[SIGNATURE_HEADERS[provider].toLowerCase()] ?? (provider === "hubspot" ? headers["x-hubspot-signature"] : undefined);
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return "invalid";
  if (provider !== "github" && provider !== "stripe" && provider !== "shopify" && provider !== "sendgrid") return readOther(provider, value, headers, url);

  if (provider === "github") {
    const hex = value.startsWith("sha256=") ? value.slice(7) : "";
    return HEX64.test(hex) ? { provider, mac: Buffer.from(hex, "hex") } : "invalid";
  }
  if (provider === "shopify") {
    const mac = /^[A-Za-z0-9+/]{43}=$/.test(value) ? Buffer.from(value, "base64") : undefined;
    return mac?.length === 32 ? { provider, mac } : "invalid";
  }
  if (provider === "stripe") {
    const parts = value.split(",").map((p) => p.trim());
    const times = parts.filter((p) => p.startsWith("t=")).map((p) => p.slice(2));
    // v0 (test-mode only, weaker) and unknown schemes are ignored, as Stripe requires.
    const macs = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3)).filter((h) => HEX64.test(h));
    if (times.length !== 1 || !SECONDS.test(times[0]) || macs.length === 0 || macs.length > 5) return "invalid";
    return { provider, macs: macs.map((h) => Buffer.from(h, "hex")), timestamp: times[0] };
  }
  const timestamp = headers[SENDGRID_TIMESTAMP];
  if (typeof timestamp !== "string" || !SECONDS.test(timestamp)) return "invalid";
  if (!/^[A-Za-z0-9+/]{80,120}={0,2}$/.test(value)) return "invalid";
  return { provider, signature: Buffer.from(value, "base64"), timestamp };
}

/** One full verification with one credential (constant-time compare for the HMAC schemes). */
export function verifyNativeSignature(native: NativeSignature, credential: string, rawBody: Buffer): boolean {
  if (native.provider === "sendgrid") {
    try {
      const key = crypto.createPublicKey({ key: Buffer.from(credential, "base64"), format: "der", type: "spki" });
      return crypto.verify("sha256", Buffer.concat([Buffer.from(native.timestamp), rawBody]), key, native.signature);
    } catch {
      return false;
    }
  }
  if ("expected" in native) {
    return native.expected(credential, rawBody).filter((d) => d.length === native.mac.length && crypto.timingSafeEqual(d, native.mac)).length > 0;
  }
  const expected = hmac("sha256", credential, native.provider === "stripe" ? `${native.timestamp}.` : "", rawBody);
  const macs = native.provider === "stripe" ? native.macs : [native.mac];
  let ok = false;
  for (const mac of macs) if (crypto.timingSafeEqual(mac, expected)) ok = true;
  return ok;
}

// Verified against when a company has no credential, so an unconfigured provider costs the same
// work as a wrong signature. Random per process; its result is never used.
const DUMMY_HMAC = crypto.randomBytes(32).toString("hex");
const DUMMY_PUBLIC_KEY = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .publicKey.export({ format: "der", type: "spki" }).toString("base64");

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

// ─── Which company, which credential ────────────────────────

/** What verified the delivery. `provider`: the stored credential of that provider. */
export type NativeCredential = "intake_grant" | "company_secret" | "provider";

export type NativeMatch<C> = {
  company: C;
  provider: SignatureProvider;
  credential: NativeCredential;
  /** ENT-07: the issue/chat source that a grant, or that provider's own stored credential, proved. */
  verifiedSource: IntakeSourceId | null;
  /** Where a `provider` credential is stored. */
  slot?: CredentialSlot;
};

type Candidate = { id: string; tenantId: string; config: unknown };

/**
 * The one company whose credential verifies the delivery. Company slugs repeat across tenants, and
 * a SendGrid credential is a public key another tenant could register: when more than one company
 * verifies, none is chosen.
 */
export function matchNative<C extends Candidate>(native: NativeSignature, candidates: C[], rawBody: Buffer, event: string): NativeMatch<C> | null {
  const matches: NativeMatch<C>[] = [];
  for (const company of candidates) {
    if (native.provider === "github") {
      const grant = activeSourceSecret(company.config, "github");
      const secret = asRecord(company.config)?.webhookSecret;
      const companySecret = typeof secret === "string" && secret ? secret : undefined;
      const byGrant = verifyNativeSignature(native, grant ?? DUMMY_HMAC, rawBody) && grant !== undefined;
      const byCompany = verifyNativeSignature(native, companySecret ?? DUMMY_HMAC, rawBody) && companySecret !== undefined;
      if (byGrant) matches.push({ company, provider: "github", credential: "intake_grant", verifiedSource: "github" });
      else if (byCompany) matches.push({ company, provider: "github", credential: "company_secret", verifiedSource: null });
      continue;
    }
    const dummy = native.provider === "sendgrid" ? DUMMY_PUBLIC_KEY : DUMMY_HMAC;
    let verified: CredentialSlot | undefined;
    for (const slot of slotsFor(native.provider, event)) {
      const stored = providerCredential(company, slot);
      if (verifyNativeSignature(native, stored ?? dummy, rawBody) && stored !== undefined) verified ??= slot;
    }
    if (verified) matches.push({ company, provider: native.provider, credential: "provider", slot: verified,
      verifiedSource: isIntakeSourceId(native.provider) ? native.provider : null });
  }
  return matches.length === 1 ? matches[0] : null;
}

// ─── What the verified delivery says: event, time, replay key ───

/**
 * What the signed GitHub body of an event must look like. The event name itself is only in an
 * unsigned header, so without this a captured `push` body could be sent again as `issues`.
 * Events not listed are matched by the header alone.
 */
const has = (b: Record<string, unknown>, key: string) => asRecord(b[key]) !== undefined;
const GITHUB_SHAPES: Record<string, (b: Record<string, unknown>) => boolean> = {
  push: (b) => typeof b.ref === "string" && typeof b.before === "string" && typeof b.after === "string",
  issues: (b) => has(b, "issue") && !has(b, "comment"),
  issue_comment: (b) => has(b, "issue") && has(b, "comment"),
  pull_request: (b) => has(b, "pull_request") && !has(b, "review") && !has(b, "comment") && !has(b, "thread"),
  deployment_status: (b) => has(b, "deployment_status"),
  release: (b) => has(b, "release"),
  workflow_run: (b) => has(b, "workflow_run") && !has(b, "deployment") && !has(b, "deployment_status"),
};

const hubspotEvents = (body: unknown) =>
  (Array.isArray(body) ? body : [body]).map(asRecord).filter((e): e is Record<string, unknown> => e !== undefined);

/** The body as the provider writes it: a form from Twilio and Mailchimp, JSON from the others. Throws when it is neither. */
export function parseNativeBody(provider: SignatureProvider, headers: IncomingHttpHeaders, rawBody: Buffer): unknown {
  if (provider === "mailchimp" || (provider === "twilio" && !isJson(headers))) {
    return Object.fromEntries(new URLSearchParams(rawBody.toString("utf8")));
  }
  return JSON.parse(rawBody.toString("utf8"));
}

/** Slack checks a new hook URL once by asking for this value back (also signed). */
export function slackChallenge(provider: SignatureProvider, body: unknown): string | undefined {
  const b = asRecord(body);
  return provider === "slack" && b?.type === "url_verification" && typeof b.challenge === "string" ? b.challenge : undefined;
}

/**
 * The event the provider names. Stripe's `type` is inside the signed body. GitHub and Shopify name
 * it only in an unsigned header: for GitHub the body must also have the event's shape, for Shopify
 * this catches a wrongly configured hook, not an attacker. SendGrid batches many events into one
 * array.
 */
export function namesEvent(provider: SignatureProvider, event: string, headers: IncomingHttpHeaders, body: unknown): boolean {
  const same = (v: unknown) => typeof v === "string" && canonicalEvent(v) === canonicalEvent(event);
  switch (provider) {
    case "github": {
      const shape = Object.hasOwn(GITHUB_SHAPES, canonicalEvent(event)) ? GITHUB_SHAPES[canonicalEvent(event)] : undefined;
      return same(headers["x-github-event"]) && (!shape || shape(asRecord(body) ?? {}));
    }
    case "shopify": return same(headers["x-shopify-topic"]);
    case "stripe": return same(asRecord(body)?.type);
    case "sendgrid": return Array.isArray(body) && body.some((e) => same(asRecord(e)?.event));
    case "slack": return asRecord(body)?.type === "event_callback" && same(asRecord(asRecord(body)?.event)?.type);
    case "jira": return same(asRecord(body)?.webhookEvent);
    case "hubspot": return hubspotEvents(body).some((e) => same(e.subscriptionType ?? e.eventType));
    case "intercom": return same(asRecord(body)?.topic);
    case "typeform": return same(asRecord(body)?.event_type);
    case "calendly": return same(asRecord(body)?.event);
    case "mailchimp": return same(asRecord(body)?.type);
    // An inbound message names no event; the hook URL, which does, is part of what Twilio signs.
    // A status callback does say its status: it must be the one the URL names, if that names one.
    case "twilio": {
      const b = asRecord(body);
      const named = canonicalEvent(event).split(/[._]/).at(-1)!;
      return /^[A-Z]{2}[a-f0-9]{32}$/i.test(String(b?.MessageSid))
        && (!TWILIO_STATUSES.has(named) || named === (b?.MessageStatus ?? "received"));
    }
  }
}

const TWILIO_STATUSES: ReadonlySet<string> = new Set([
  "accepted", "scheduled", "queued", "sending", "sent", "delivered", "undelivered", "failed", "read", "canceled", "receiving", "received",
]);

/** HubSpot sends the events of all its subscriptions to one URL, in one batch: only those of this URL go on. */
export function onlyNamed(provider: SignatureProvider, event: string, headers: IncomingHttpHeaders, body: unknown): unknown {
  return provider === "hubspot" && Array.isArray(body) ? body.filter((e) => namesEvent(provider, event, headers, [e])) : body;
}

const isoMs = (v: unknown): number | undefined => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : undefined;
};

/**
 * Times GitHub's own servers write into a payload. Commit and author dates are left out on purpose:
 * whoever pushes chooses them, and a future one would keep a captured delivery alive.
 */
const GITHUB_TIMES: ReadonlyArray<readonly [string, string]> = [
  ["pull_request", "updated_at"], ["deployment_status", "updated_at"], ["deployment_status", "created_at"],
  ["issue", "updated_at"], ["comment", "updated_at"], ["review", "submitted_at"], ["discussion", "updated_at"],
  ["release", "updated_at"], ["release", "published_at"], ["workflow_run", "updated_at"],
  ["repository", "updated_at"], ["repository", "pushed_at"],
];

const epochMs = (v: unknown, unit: 1 | 1000): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) ? v * unit : undefined;

/** The newest provider-written time inside the signed body, or undefined when it carries none. */
function payloadTimeMs(provider: SignatureProvider, body: unknown): number | undefined {
  if (provider === "hubspot") {
    const times = hubspotEvents(body).map((e) => epochMs(e.occurredAt, 1)).filter((t): t is number => t !== undefined);
    return times.length > 0 ? Math.max(...times) : undefined;
  }
  const b = asRecord(body);
  if (!b) return undefined;
  if (provider === "shopify") return isoMs(b.updated_at) ?? isoMs(b.created_at);
  if (provider === "jira") return epochMs(b.timestamp, 1);
  if (provider === "intercom") return epochMs(b.created_at, 1000);
  if (provider === "typeform") return isoMs(asRecord(b.form_response)?.submitted_at);
  const times = GITHUB_TIMES.map(([object, field]) => {
    const v = asRecord(b[object])?.[field];
    // push deliveries carry repository.pushed_at as epoch seconds
    return epochMs(v, 1000) ?? isoMs(v);
  }).filter((t): t is number => t !== undefined);
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** The signed time of a verified delivery, or null when it is missing, too old or in the future. */
export function signedTimeMs(native: NativeSignature, body: unknown, now: number): number | null {
  if (native.provider === "twilio") return now; // no time anywhere: see the replay note at the top
  const signed = "timestamp" in native ? Number(native.timestamp) * 1000 : "signedAtMs" in native ? native.signedAtMs : undefined;
  const timed = signed !== undefined;
  const at = signed ?? payloadTimeMs(native.provider, body);
  if (at === undefined || at > now + SIGNED_TIME_TOLERANCE_MS) return null;
  return now - at <= (timed ? SIGNED_TIME_TOLERANCE_MS : NATIVE_WINDOW_MS) ? at : null;
}

/** The provider's own id of one happening, where it documents one that a retry repeats. */
function ownIdentity(provider: SignatureProvider, event: string, body: unknown): string | undefined {
  const b = asRecord(body);
  const id = (v: unknown, ...more: unknown[]) => (typeof v === "string" && v !== "" ? `id:${JSON.stringify([v, ...more])}` : undefined);
  switch (provider) {
    case "stripe": return typeof b?.id === "string" && b.id.startsWith("evt_") ? `id:${b.id}` : undefined;
    case "slack": return id(b?.event_id);
    case "twilio": return id(b?.MessageSid, canonicalEvent(event), b?.MessageStatus ?? null);
    case "intercom": return id(b?.id);
    case "typeform": return id(b?.event_id);
    case "calendly": return id(asRecord(b?.payload)?.uri, canonicalEvent(event));
    // A retry raises attemptNumber inside the body, so the rest of each notification is the identity.
    case "hubspot": return `id:${JSON.stringify(hubspotEvents(body).map(({ attemptNumber: _attempt, ...e }) => e))}`;
    default: return undefined;
  }
}

/**
 * What makes a delivery "the same one" for the replay marker. A provider retry repeats the body
 * (Stripe signs it again with a new time, so its event id is used). Shopify sends equal bodies for
 * two topics of one change, so its key keeps the event.
 */
export function replayIdentity(provider: SignatureProvider, event: string, body: unknown, rawBody: Buffer): string {
  const own = ownIdentity(provider, event, body);
  const material = own !== undefined
    ? Buffer.from(own)
    : Buffer.concat([Buffer.from(provider === "shopify" ? `${canonicalEvent(event)}\n` : "body\n"), rawBody]);
  return `${provider}:${crypto.createHash("sha256").update(material).digest("hex")}`;
}

// ─── Which pipelines a stored provider credential may start ───

export type ProviderRefusal = "provider_not_for_pipeline";

/** A provider credential starts only pipelines that name exactly that provider (template or `webhookSource`). */
export function decideProvider(pipelineConfig: unknown, provider: StoredProvider): boolean {
  const config = asRecord(pipelineConfig) ?? {};
  const tpl = asRecord(config.webhookTemplate);
  const catalog = typeof tpl?.templateId === "string" ? getWebhookTemplateById(tpl.templateId)?.provider : undefined;
  const named = [catalog, tpl?.provider, config.webhookSource]
    .filter((p): p is string => typeof p === "string" && p.trim() !== "")
    .map((p) => p.trim().toLowerCase());
  return named.length > 0 && named.every((p) => p === provider);
}

/**
 * What a delivery verified with a provider's stored credential may start. Slack, Twilio, Jira, HubSpot and
 * Intercom are also issue/chat sources: for a pipeline fed by such a source the intake rule decides (exactly
 * that source), for any other pipeline the one above.
 */
export function refuseProvider(pipelineConfig: unknown, provider: StoredProvider): ProviderRefusal | IntakeRefusal | undefined {
  if (isIntakeSourceId(provider) && intakeSourcesOf(pipelineConfig).size > 0) {
    const intake = decideIntake(pipelineConfig, provider);
    return intake.allow ? undefined : intake.reason;
  }
  return decideProvider(pipelineConfig, provider) ? undefined : "provider_not_for_pipeline";
}

// ─── Stored provider credentials (Company.config.providerSignatures) ───

export const PROVIDER_SIGNATURES_KEY = "providerSignatures";

type Owner = { id: string; tenantId: string };
type Entry = { sealed?: string; setBy: string; setAt: string; revokedBy?: string; revokedAt?: string };

/** Where a credential is kept: per provider, for Stripe also per event (`stripe:invoice.paid`), and SendGrid's inbound-mail key. */
export type CredentialSlot = StoredProvider | `stripe:${string}` | `sendgrid:${typeof INBOUND_MAIL_EVENT}`;

/** The slot of an admin request; undefined when `event` is malformed or given for another provider than Stripe. */
export function credentialSlot(provider: StoredProvider, event: unknown): CredentialSlot | undefined {
  if (event === undefined) return provider;
  if (provider === "sendgrid" && event === INBOUND_MAIL_EVENT) return `sendgrid:${INBOUND_MAIL_EVENT}`;
  if (provider !== "stripe" || typeof event !== "string" || event.length === 0 || event.length > 100) return undefined;
  return `stripe:${canonicalEvent(event)}`;
}

const slotsFor = (provider: StoredProvider, event: string): CredentialSlot[] =>
  provider === "stripe" ? [`stripe:${canonicalEvent(event)}`, provider]
    : provider === "sendgrid" && event === INBOUND_MAIL_EVENT ? [`sendgrid:${INBOUND_MAIL_EVENT}`] : [provider];

const entriesOf = (config: unknown) => asRecord(asRecord(config)?.[PROVIDER_SIGNATURES_KEY]) ?? {};
const aad = (o: Owner, slot: CredentialSlot) => `${o.tenantId}|${o.id}|webhook-provider-signature|${slot}`;

const sealedOf = (config: unknown, slot: CredentialSlot): string | undefined => {
  const e = asRecord(entriesOf(config)[slot]);
  return e && e.revokedAt === undefined && typeof e.sealed === "string" && e.sealed.startsWith("v4:") ? e.sealed : undefined;
};

function providerCredential(company: Candidate, slot: CredentialSlot): string | undefined {
  const sealed = sealedOf(company.config, slot);
  return sealed ? openSealed(sealed, company.tenantId, aad(company, slot)) : undefined;
}

/** The credential as the provider shows it, checked for shape; undefined when it cannot be one. */
export function parseProviderCredential(provider: StoredProvider, input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const v = input.trim();
  if (provider === "stripe") return /^whsec_[A-Za-z0-9+/=_-]{16,250}$/.test(v) ? v : undefined;
  if (provider !== "sendgrid") return /^[\x21-\x7e]{16,256}$/.test(v) ? v : undefined;
  if (!/^[A-Za-z0-9+/]{100,200}={0,2}$/.test(v)) return undefined;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(v, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Configured credentials without their values, for the admin API. `event` null: the provider-wide one. */
export function describeProviderSignatures(config: unknown) {
  const perEvent = Object.keys(entriesOf(config)).filter((k) => k.includes(":")).sort() as CredentialSlot[];
  return [...STORED_PROVIDERS, ...perEvent].map((slot: CredentialSlot) => {
    const e = asRecord(entriesOf(config)[slot]);
    const provider = slot.split(":")[0] as StoredProvider;
    return {
      provider,
      event: isStoredProvider(slot) ? null : slot.slice(provider.length + 1),
      header: SIGNATURE_HEADERS[provider],
      active: sealedOf(config, slot) !== undefined,
      setAt: typeof e?.setAt === "string" ? e.setAt : null,
      revokedAt: typeof e?.revokedAt === "string" ? e.revokedAt : null,
    };
  });
}

/** Whether a delivery of this provider and event has a credential it could be verified with. */
export const hasProviderCredential = (config: unknown, provider: StoredProvider, event: string): boolean =>
  slotsFor(provider, event).some((slot) => sealedOf(config, slot) !== undefined);

/** Most entries kept per company (`/hooks` reads the whole config on every delivery). */
export const MAX_CREDENTIAL_SLOTS = 50;

/**
 * Room for one more credential: `drop` names a revoked entry that must go first; undefined when all are active.
 * `view` is the config with its stored values in place (credential-store.ts), so a revoked pointer counts as revoked.
 */
export function roomForCredential(view: unknown, slot: CredentialSlot): { drop?: string } | undefined {
  const entries = entriesOf(view);
  if (Object.hasOwn(entries, slot) || Object.keys(entries).length < MAX_CREDENTIAL_SLOTS) return {};
  const revoked = Object.keys(entries).find((k) => asRecord(entries[k])?.revokedAt !== undefined);
  return revoked === undefined ? undefined : { drop: revoked };
}

/** Config with the credential set (at the limit a revoked entry makes room), or undefined when all are active. */
export function withProviderCredential(company: Candidate, slot: CredentialSlot, credential: string, actor: string, now: Date, view: unknown = company.config) {
  const room = roomForCredential(view, slot);
  if (!room) return undefined;
  const entries = { ...entriesOf(company.config) };
  if (room.drop !== undefined) delete entries[room.drop];
  const entry: Entry = {
    sealed: seal(credential, company.tenantId, aad(company, slot)), setBy: actor, setAt: now.toISOString(),
  };
  return { ...(asRecord(company.config) ?? {}), [PROVIDER_SIGNATURES_KEY]: { ...entries, [slot]: entry } };
}

/** Config with the credential dropped, or undefined when none is active. */
export function withRevokedProviderCredential(config: unknown, slot: CredentialSlot, actor: string, now: Date) {
  if (sealedOf(config, slot) === undefined) return undefined;
  const { sealed: _dropped, ...rest } = asRecord(entriesOf(config)[slot])!;
  return {
    ...(asRecord(config) ?? {}),
    [PROVIDER_SIGNATURES_KEY]: { ...entriesOf(config), [slot]: { ...rest, revokedBy: actor, revokedAt: now.toISOString() } },
  };
}
