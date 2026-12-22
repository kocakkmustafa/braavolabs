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
 *
 * Credentials:
 *  - GitHub lets the owner choose the secret, so it uses the two we already have: the company's
 *    `github` intake grant (proves the source, ENT-07) or the company webhookSecret (same reach
 *    as our own signature scheme).
 *  - Stripe, Shopify and SendGrid issue the credential. An admin stores it per company, sealed
 *    (AES-256-GCM, bound to tenant + company + provider), in Company.config.providerSignatures.
 *    It starts only pipelines of that provider (decideProvider). Stripe issues one secret per
 *    endpoint and a hook URL carries one event, so a Stripe credential can be stored per event.
 *
 * Replay: a signature that covers a time is accepted for 5 minutes. One that does not (GitHub,
 * Shopify) is accepted only while a time the provider wrote INSIDE the signed body is at most
 * NATIVE_WINDOW_MS old, and the router's replay marker outlives that window, so a captured
 * delivery is refused by one of the two at any later moment (as long as Redis keeps the marker).
 */
import crypto from "crypto";
import type { IncomingHttpHeaders } from "http";
import { decryptForTenant, encryptForTenant } from "../../lib/encryption";
import { logger } from "../../lib/logger";
import { activeSourceSecret, type IntakeSourceId } from "./intake-source";
import { getWebhookTemplateById } from "./templates";
import { canonicalEvent } from "./trigger-origin";

export type SignatureProvider = "github" | "stripe" | "shopify" | "sendgrid";
export type StoredProvider = Exclude<SignatureProvider, "github">;

export const STORED_PROVIDERS: readonly StoredProvider[] = ["stripe", "shopify", "sendgrid"];
export const isStoredProvider = (v: unknown): v is StoredProvider =>
  typeof v === "string" && (STORED_PROVIDERS as readonly string[]).includes(v);

export const SIGNATURE_HEADERS: Record<SignatureProvider, string> = {
  github: "X-Hub-Signature-256",
  stripe: "Stripe-Signature",
  shopify: "X-Shopify-Hmac-Sha256",
  sendgrid: "X-Twilio-Email-Event-Webhook-Signature",
};
const SENDGRID_TIMESTAMP = "x-twilio-email-event-webhook-timestamp";

/** Tolerance for signatures that cover a timestamp (Stripe's own default). */
export const SIGNED_TIME_TOLERANCE_MS = 5 * 60 * 1000;
/** Oldest signed payload time accepted from GitHub and Shopify (GitHub redelivers for 3 days). */
export const NATIVE_WINDOW_MS = 72 * 60 * 60 * 1000;
/** The replay marker must outlive the window plus the clock skew allowed ahead. */
export const NATIVE_REPLAY_TTL_S = (NATIVE_WINDOW_MS + 2 * SIGNED_TIME_TOLERANCE_MS) / 1000;
/**
 * The marker has two phases. PROCESSING is short, so a delivery whose process died can be sent
 * again; a second copy arriving meanwhile gets 503, not "duplicate". DONE is written just before
 * the first run is created and lasts NATIVE_REPLAY_TTL_S.
 */
export const MARKER_PROCESSING = "processing";
export const MARKER_DONE = "done";
export const NATIVE_PROCESSING_TTL_S = 5 * 60;

export type NativeSignature =
  | { provider: "github" | "shopify"; mac: Buffer }
  | { provider: "stripe"; macs: Buffer[]; timestamp: string }
  | { provider: "sendgrid"; signature: Buffer; timestamp: string };

const HEX64 = /^[a-f0-9]{64}$/i;
const SECONDS = /^\d{9,11}$/;

/**
 * The native signature of a delivery: null when no native header is present, "invalid" when more
 * than one provider is claimed or the header is malformed (the router answers 401).
 */
export function readNativeSignature(headers: IncomingHttpHeaders): NativeSignature | "invalid" | null {
  const present = (Object.keys(SIGNATURE_HEADERS) as SignatureProvider[])
    .filter((p) => headers[SIGNATURE_HEADERS[p].toLowerCase()] !== undefined);
  if (present.length === 0) return null;
  if (present.length > 1) return "invalid";
  const [provider] = present;
  const value = headers[SIGNATURE_HEADERS[provider].toLowerCase()];
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return "invalid";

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
  const hmac = crypto.createHmac("sha256", credential);
  if (native.provider === "stripe") hmac.update(`${native.timestamp}.`);
  const expected = hmac.update(rawBody).digest();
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
  /** ENT-07: set only when a source grant verified the delivery. */
  verifiedSource: IntakeSourceId | null;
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
    let verified = false;
    for (const slot of slotsFor(native.provider, event)) {
      const stored = providerCredential(company, slot);
      if (verifyNativeSignature(native, stored ?? dummy, rawBody) && stored !== undefined) verified = true;
    }
    if (verified) matches.push({ company, provider: native.provider, credential: "provider", verifiedSource: null });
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
  push: (b) => typeof b.ref === "string" && b.ref_type === undefined,
  issues: (b) => has(b, "issue") && !has(b, "comment"),
  issue_comment: (b) => has(b, "issue") && has(b, "comment"),
  pull_request: (b) => has(b, "pull_request") && !has(b, "review") && !has(b, "comment") && !has(b, "thread"),
  deployment_status: (b) => has(b, "deployment_status"),
  release: (b) => has(b, "release"),
  workflow_run: (b) => has(b, "workflow_run"),
};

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
  }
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

/** The newest provider-written time inside the signed body, or undefined when it carries none. */
function payloadTimeMs(provider: "github" | "shopify", body: unknown): number | undefined {
  const b = asRecord(body);
  if (!b) return undefined;
  if (provider === "shopify") return isoMs(b.updated_at) ?? isoMs(b.created_at);
  const times = GITHUB_TIMES.map(([object, field]) => {
    const v = asRecord(b[object])?.[field];
    // push deliveries carry repository.pushed_at as epoch seconds
    return typeof v === "number" && Number.isSafeInteger(v) ? v * 1000 : isoMs(v);
  }).filter((t): t is number => t !== undefined);
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** The signed time of a verified delivery, or null when it is missing, too old or in the future. */
export function signedTimeMs(native: NativeSignature, body: unknown, now: number): number | null {
  const timed = native.provider === "stripe" || native.provider === "sendgrid";
  const at = timed ? Number(native.timestamp) * 1000 : payloadTimeMs(native.provider, body);
  if (at === undefined || at > now + SIGNED_TIME_TOLERANCE_MS) return null;
  return now - at <= (timed ? SIGNED_TIME_TOLERANCE_MS : NATIVE_WINDOW_MS) ? at : null;
}

/**
 * What makes a delivery "the same one" for the replay marker. A provider retry repeats the body
 * (Stripe signs it again with a new time, so its event id is used). Shopify sends equal bodies for
 * two topics of one change, so its key keeps the event.
 */
export function replayIdentity(provider: SignatureProvider, event: string, body: unknown, rawBody: Buffer): string {
  const id = asRecord(body)?.id;
  const material = provider === "stripe" && typeof id === "string" && id.startsWith("evt_")
    ? Buffer.from(`id:${id}`)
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

// ─── Stored provider credentials (Company.config.providerSignatures) ───

export const PROVIDER_SIGNATURES_KEY = "providerSignatures";

type Owner = { id: string; tenantId: string };
type Entry = { sealed?: string; setBy: string; setAt: string; revokedBy?: string; revokedAt?: string };

/** Where a credential is kept: per provider, or for Stripe also per event (`stripe:invoice.paid`). */
export type CredentialSlot = StoredProvider | `stripe:${string}`;

/** The slot of an admin request; undefined when `event` is malformed or given for another provider than Stripe. */
export function credentialSlot(provider: StoredProvider, event: unknown): CredentialSlot | undefined {
  if (event === undefined) return provider;
  if (provider !== "stripe" || typeof event !== "string" || event.length === 0 || event.length > 100) return undefined;
  return `stripe:${canonicalEvent(event)}`;
}

const slotsFor = (provider: StoredProvider, event: string): CredentialSlot[] =>
  provider === "stripe" ? [`stripe:${canonicalEvent(event)}`, provider] : [provider];

const entriesOf = (config: unknown) => asRecord(asRecord(config)?.[PROVIDER_SIGNATURES_KEY]) ?? {};
const aad = (o: Owner, slot: CredentialSlot) => `${o.tenantId}|${o.id}|webhook-provider-signature|${slot}`;

const sealedOf = (config: unknown, slot: CredentialSlot): string | undefined => {
  const e = asRecord(entriesOf(config)[slot]);
  return e && e.revokedAt === undefined && typeof e.sealed === "string" && e.sealed.startsWith("v4:") ? e.sealed : undefined;
};

// Unsealing runs scrypt (~50 ms, blocking) and /hooks is unauthenticated: open each ciphertext once
// per process. The key includes the AAD, so a copied ciphertext never reuses another row's result.
// Failures are remembered too. A revoked or replaced credential is no longer in the config, so its
// entry is never asked for again.
const OPENED_MAX = 500;
const opened = new Map<string, string | null>();

function providerCredential(company: Candidate, slot: CredentialSlot): string | undefined {
  const sealed = sealedOf(company.config, slot);
  if (!sealed) return undefined;
  const bound = aad(company, slot);
  const key = `${bound}|${sealed}`;
  let value = opened.get(key);
  if (value === undefined) {
    try {
      value = decryptForTenant(sealed, company.tenantId, bound);
    } catch {
      logger.warn({ companyId: company.id, slot }, "Webhook provider credential cannot be opened");
      value = null;
    }
    if (opened.size >= OPENED_MAX) opened.delete(opened.keys().next().value as string);
    opened.set(key, value);
  }
  return value ?? undefined;
}

/** The credential as the provider shows it, checked for shape; undefined when it cannot be one. */
export function parseProviderCredential(provider: StoredProvider, input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const v = input.trim();
  if (provider === "stripe") return /^whsec_[A-Za-z0-9+/=_-]{16,250}$/.test(v) ? v : undefined;
  if (provider === "shopify") return /^[\x21-\x7e]{16,256}$/.test(v) ? v : undefined;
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
  const perEvent = Object.keys(entriesOf(config)).filter((k): k is `stripe:${string}` => k.startsWith("stripe:")).sort();
  return [...STORED_PROVIDERS, ...perEvent].map((slot: CredentialSlot) => {
    const e = asRecord(entriesOf(config)[slot]);
    const provider = isStoredProvider(slot) ? slot : "stripe";
    return {
      provider,
      event: isStoredProvider(slot) ? null : slot.slice("stripe:".length),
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

/** Config with the credential set, or undefined when it would be one entry too many. */
export function withProviderCredential(company: Candidate, slot: CredentialSlot, credential: string, actor: string, now: Date) {
  const entries = entriesOf(company.config);
  if (!Object.hasOwn(entries, slot) && Object.keys(entries).length >= MAX_CREDENTIAL_SLOTS) return undefined;
  const entry: Entry = {
    sealed: encryptForTenant(credential, company.tenantId, aad(company, slot)), setBy: actor, setAt: now.toISOString(),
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
