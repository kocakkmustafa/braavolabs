/**
 * OTO-09 (6) — e-mail as a trigger, with its own proof of origin. EMAIL_TRIGGER, default OFF.
 *
 * A webhook signature proves the relay that posted the mail, not who wrote it, and a relay's own
 * "DKIM pass" is only its word. So the whole original message must come along and is checked here:
 *
 *  1. DKIM (RFC 6376): a valid rsa-sha256 or ed25519-sha256 signature whose domain is the domain of the
 *     From address (or a parent of it), with the key read from that domain's DNS. From, To, Date,
 *     Message-ID and, if present, Cc and Subject must be signed and occur once; `l=` is refused, so the
 *     body is covered to its end.
 *  2. Addressed: the signed To or Cc names the pipeline's own mailbox. Otherwise anyone who ever got a
 *     mail from a consented sender could forward it here.
 *  3. Fresh: the signed Date is at most 72 hours old; the run id is derived from the signed Message-ID,
 *     so one mail starts a pipeline once, however often it arrives.
 *  4. Consent: an admin allowed this address for this pipeline (sender-grants.ts). Checked before DNS.
 *
 * What the run gets is only what was signed: the signed headers and the body, nothing the relay added.
 * It is still text somebody wrote, not an instruction with authority of its own.
 */
import crypto from "crypto";
import { Resolver } from "dns/promises";
import { INBOUND_MAIL_EVENT } from "./provider-signature";
import { normalizeSender } from "./sender-grants";
import { triggerOriginGateEnabled } from "./trigger-origin";

export const emailTriggerEnabled = (): boolean => process.env.EMAIL_TRIGGER === "true" && triggerOriginGateEnabled();

/** The event of an inbound mail: `/hooks/<slug>/email.received`. */
export const EMAIL_EVENT = INBOUND_MAIL_EVENT;
export const MAIL_WINDOW_MS = 72 * 60 * 60 * 1000;
const AHEAD_MS = 5 * 60 * 1000;

/** A pipeline an admin set up for mail: the label, the event, no template of a relay. */
export function isMailPipeline(pipelineConfig: unknown): boolean {
  const c = pipelineConfig !== null && typeof pipelineConfig === "object" ? (pipelineConfig as Record<string, unknown>) : {};
  return c.webhookSource === "email" && c.webhookTemplate === undefined
    && Array.isArray(c.webhookEvents) && c.webhookEvents.includes(EMAIL_EVENT);
}

export type EmailRefusal =
  | "email_message_missing" | "email_malformed" | "email_mailbox_not_set" | "email_not_addressed"
  | "email_too_old" | "email_sender_not_allowed" | "email_signature_invalid" | "email_check_unavailable";

export type VerifiedMail = {
  from: string; signedBy: string; messageId: string; date: string; subject: string;
  /** Signed headers in message order, unfolded. */
  headers: Array<[string, string]>;
  body: string;
};
export type EmailVerdict = { ok: true; mail: VerifiedMail } | { ok: false; reason: EmailRefusal };

type Header = { name: string; raw: string; value: string };
type Message = { headers: Header[]; body: Buffer };
export type ResolveTxt = (name: string) => Promise<string[][]>;

// ─── The message out of the delivery ────────────────────────

/** The `email` field of SendGrid's Inbound Parse ("POST the raw, full MIME message"), byte for byte. */
export function multipartField(contentType: unknown, body: Buffer, field: string): Buffer | undefined {
  if (typeof contentType !== "string" || !/^multipart\/form-data\s*;/i.test(contentType)) return undefined;
  const m = /;\s*boundary=(?:"([^"\r\n]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType);
  if (!m) return undefined;
  const mark = Buffer.from(`--${m[1] ?? m[2]}`);
  const found: Buffer[] = [];
  let at = body.indexOf(mark);
  while (at !== -1) {
    const start = at + mark.length;
    if (body.subarray(start, start + 2).toString("latin1") !== "\r\n") break; // "--": the end
    const next = body.indexOf(Buffer.concat([Buffer.from("\r\n"), mark]), start);
    if (next === -1) return undefined;
    const split = body.indexOf("\r\n\r\n", start);
    if (split !== -1 && split < next) {
      const head = body.subarray(start, split).toString("latin1");
      if (new RegExp(`^content-disposition:\\s*form-data;(?:[^\\r\\n]*;)?\\s*name="${field}"`, "im").test(head)) found.push(body.subarray(split + 4, next));
    }
    at = next + 2;
  }
  return found.length === 1 ? found[0] : undefined;
}

/** The message a relay signed with our own scheme: `{ "rawEmail": "<base64>" }`. */
export function relayedMessage(body: unknown): Buffer | undefined {
  const raw = body !== null && typeof body === "object" ? (body as Record<string, unknown>).rawEmail : undefined;
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/[\r\n]/g, "");
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text) ? Buffer.from(text, "base64") : undefined;
}

// ─── Reading the message ────────────────────────────────────

function parseMessage(input: Buffer): Message | undefined {
  // latin1 keeps every byte; a relay may have turned CRLF into LF.
  const text = input.toString("latin1").replace(/\r?\n/g, "\r\n");
  if (/\r(?!\n)/.test(text)) return undefined;
  const cut = text.indexOf("\r\n\r\n");
  if (cut <= 0) return undefined;
  const headers: Header[] = [];
  for (const line of text.slice(0, cut).split("\r\n")) {
    if (/^[ \t]/.test(line)) {
      const last = headers.at(-1);
      if (!last) return undefined;
      last.raw += `\r\n${line}`;
      continue;
    }
    const m = /^([\x21-\x39\x3b-\x7e]+)[ \t]*:/.exec(line);
    if (!m || headers.length >= 500) return undefined;
    headers.push({ name: m[1].toLowerCase(), raw: line, value: "" });
  }
  for (const h of headers) h.value = h.raw.slice(h.raw.indexOf(":") + 1).replace(/\r\n(?=[ \t])/g, "").trim();
  return { headers, body: Buffer.from(text.slice(cut + 4), "latin1") };
}

const ONCE = ["from", "to", "cc", "subject", "date", "message-id", "content-type", "content-transfer-encoding", "mime-version"];
const MUST_BE_SIGNED = ["from", "to", "date", "message-id"];
/** Anyone can send a mail: these headers are read by patterns before anything is proven, so they stay short. */
const LONGEST: Record<string, number> = { from: 1_000, date: 100, "message-id": 1_000, to: 8_000, cc: 8_000 };

const unquoted = (v: string) => v.replace(/"(?:\\.|[^"\\])*"/g, "");
function addressOf(part: string): string | undefined {
  const m = /^[^<>@,;:()]*<\s*([^<>\s]+)\s*>$/.exec(part.trim());
  return normalizeSender("email", m ? m[1] : part);
}
/** Exactly one author, in a form no two readers can take differently. */
const fromAddress = (value: string): string | undefined => {
  const v = unquoted(value);
  return /[,;:()"]/.test(v) ? undefined : addressOf(v);
};
const addressList = (value: string): string[] =>
  unquoted(value).split(",").map(addressOf).filter((a): a is string => a !== undefined);

// ─── DKIM ───────────────────────────────────────────────────

function tagList(value: string): Map<string, string> | undefined {
  const tags = new Map<string, string>();
  for (const part of value.split(";")) {
    if (part.trim() === "") continue;
    const eq = part.indexOf("=");
    const name = part.slice(0, eq).trim();
    if (eq < 1 || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || tags.has(name)) return undefined;
    tags.set(name, part.slice(eq + 1).trim());
  }
  return tags;
}

const relaxedHeader = (h: Header) =>
  `${h.name}:${h.raw.slice(h.raw.indexOf(":") + 1).replace(/\r\n/g, "").replace(/[ \t]+/g, " ").trim()}`;

function canonicalBody(body: Buffer, relaxed: boolean): Buffer {
  let text = body.toString("latin1");
  if (relaxed) text = text.split("\r\n").map((l) => l.replace(/[ \t]+/g, " ").replace(/ $/, "")).join("\r\n");
  let end = text.length;
  while (end >= 2 && text.charCodeAt(end - 1) === 10 && text.charCodeAt(end - 2) === 13) end -= 2;
  text = text.slice(0, end);
  return Buffer.from(text === "" ? (relaxed ? "" : "\r\n") : `${text}\r\n`, "latin1");
}

const HOST = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const under = (domain: string, parent: string) => domain === parent || domain.endsWith(`.${parent}`);

type Signature = { header: Header; tags: Map<string, string>; domain: string; selector: string; names: string[]; ed: boolean };

/** A signature we are willing to check: aligned with the author, complete, not expired. */
function usableSignature(header: Header, fromDomain: string, present: Set<string>, now: number): Signature | undefined {
  const tags = tagList(header.value);
  const get = (k: string) => tags?.get(k)?.replace(/\s+/g, "") ?? "";
  if (!tags || get("v") !== "1" || tags.has("l")) return undefined;
  const alg = get("a").toLowerCase();
  if (alg !== "rsa-sha256" && alg !== "ed25519-sha256") return undefined;
  const domain = get("d").toLowerCase();
  const selector = get("s").toLowerCase();
  if (!HOST.test(domain) || !domain.includes(".") || !HOST.test(selector) || !under(fromDomain, domain)) return undefined;
  const identity = get("i").toLowerCase();
  if (identity && !under(identity.slice(identity.lastIndexOf("@") + 1), domain)) return undefined;
  const expires = get("x");
  if (expires && !(/^\d{1,12}$/.test(expires) && Number(expires) * 1000 > now)) return undefined;
  const names = get("h").toLowerCase().split(":").filter(Boolean);
  if ([...MUST_BE_SIGNED, ...["cc", "subject"].filter((n) => present.has(n))].some((n) => !names.includes(n))) return undefined;
  return { header, tags, domain, selector, names, ed: alg === "ed25519-sha256" };
}

function publicKey(record: string, sig: Signature): crypto.KeyObject | undefined {
  const tags = tagList(record);
  if (!tags || (tags.has("v") && tags.get("v") !== "DKIM1")) return undefined;
  const list = (k: string) => tags.get(k)?.toLowerCase().split(":").map((x) => x.trim());
  if ((tags.get("k")?.toLowerCase() ?? "rsa") !== (sig.ed ? "ed25519" : "rsa")) return undefined;
  if (list("h") && !list("h")!.includes("sha256")) return undefined;
  if (list("s") && !list("s")!.some((x) => x === "*" || x === "email")) return undefined;
  const flags = list("t") ?? [];
  if (flags.includes("y")) return undefined; // the domain is only testing: treat as unsigned
  const identity = sig.tags.get("i")?.replace(/\s+/g, "").toLowerCase();
  if (flags.includes("s") && identity && identity.slice(identity.lastIndexOf("@") + 1) !== sig.domain) return undefined;
  const p = Buffer.from(tags.get("p")?.replace(/\s+/g, "") ?? "", "base64");
  if (p.length === 0) return undefined; // revoked
  try {
    if (sig.ed) {
      if (p.length !== 32) return undefined;
      return crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), p]), format: "der", type: "spki" });
    }
    let key: crypto.KeyObject;
    try { key = crypto.createPublicKey({ key: p, format: "der", type: "spki" }); }
    catch { key = crypto.createPublicKey({ key: p, format: "der", type: "pkcs1" }); }
    return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 1024 ? key : undefined;
  } catch {
    return undefined;
  }
}

function signatureHolds(sig: Signature, message: Message, key: crypto.KeyObject): boolean {
  const [head = "simple", body = "simple"] = (sig.tags.get("c") ?? "simple/simple").toLowerCase().split("/").map((x) => x.trim());
  if (![head, body].every((c) => c === "simple" || c === "relaxed")) return false;
  const digest = crypto.createHash("sha256").update(canonicalBody(message.body, body === "relaxed")).digest();
  const claimed = Buffer.from(sig.tags.get("bh")?.replace(/\s+/g, "") ?? "", "base64");
  if (claimed.length !== digest.length || !crypto.timingSafeEqual(claimed, digest)) return false;
  // Repeated names are taken from the bottom up; a name that is not there (any more) signs its absence.
  const left = new Map<string, Header[]>();
  for (const h of message.headers) left.set(h.name, [...(left.get(h.name) ?? []), h]);
  const canon = (h: Header) => (head === "relaxed" ? relaxedHeader(h) : h.raw);
  const signed = sig.names.map((n) => left.get(n)?.pop()).filter((h): h is Header => h !== undefined).map((h) => `${canon(h)}\r\n`);
  // The signature's own header with an empty b=, without the closing line end.
  const own = sig.header.raw.replace(/((?:^[^:]*:|;)\s*b\s*=)[^;]*/, "$1");
  const data = Buffer.from(signed.join("") + canon({ ...sig.header, raw: own }), "latin1");
  const value = Buffer.from(sig.tags.get("b")?.replace(/\s+/g, "") ?? "", "base64");
  try {
    return sig.ed
      ? crypto.verify(null, crypto.createHash("sha256").update(data).digest(), key, value)
      : crypto.verify("sha256", data, key, value);
  } catch {
    return false;
  }
}

const systemResolver: ResolveTxt = (name) => {
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  return resolver.resolveTxt(name);
};
const NO_RECORD = new Set(["ENOTFOUND", "ENODATA"]);

/** Checks one message for one pipeline. `mayStart` answers whether the author has this pipeline's consent. */
export async function verifyMail(p: {
  message: Buffer | undefined; mailbox: unknown; now: number;
  mayStart: (sender: string) => Promise<boolean>; resolveTxt?: ResolveTxt;
}): Promise<EmailVerdict> {
  const no = (reason: EmailRefusal): EmailVerdict => ({ ok: false, reason });
  const mailbox = normalizeSender("email", p.mailbox);
  if (!mailbox) return no("email_mailbox_not_set");
  if (!p.message) return no("email_message_missing");
  const message = parseMessage(p.message);
  if (!message) return no("email_malformed");
  const all = (name: string) => message.headers.filter((h) => h.name === name);
  if (ONCE.some((n) => all(n).length > 1) || MUST_BE_SIGNED.some((n) => all(n).length !== 1)) return no("email_malformed");
  const value = (name: string) => all(name)[0]?.value ?? "";
  if (Object.entries(LONGEST).some(([name, most]) => value(name).length > most)) return no("email_malformed");

  const from = fromAddress(value("from"));
  const messageId = value("message-id");
  const at = Date.parse(value("date").replace(/\s*\([^()]*\)\s*$/, ""));
  if (!from || !/^<[^<>\s]{3,900}>$/.test(messageId) || !Number.isFinite(at)) return no("email_malformed");
  if (![...addressList(value("to")), ...addressList(value("cc"))].includes(mailbox)) return no("email_not_addressed");
  if (at > p.now + AHEAD_MS || p.now - at > MAIL_WINDOW_MS) return no("email_too_old");
  if (!await p.mayStart(from)) return no("email_sender_not_allowed");

  const present = new Set(message.headers.map((h) => h.name));
  const fromDomain = from.slice(from.lastIndexOf("@") + 1);
  const signatures = all("dkim-signature").map((h) => usableSignature(h, fromDomain, present, p.now))
    .filter((s): s is Signature => s !== undefined).slice(0, 3);
  let unavailable = false;
  for (const sig of signatures) {
    let records: string[][];
    try {
      records = await (p.resolveTxt ?? systemResolver)(`${sig.selector}._domainkey.${sig.domain}`);
    } catch (err) {
      if (!NO_RECORD.has((err as { code?: string }).code ?? "")) unavailable = true;
      continue;
    }
    const key = records.length === 1 ? publicKey(records[0].join(""), sig) : undefined;
    if (!key || !signatureHolds(sig, message, key)) continue;
    const signedNames = new Set(sig.names);
    // A name that is repeated in the message but not as often in h= has unsigned copies: leave it out.
    const whole = (n: string) => sig.names.filter((x) => x === n).length >= all(n).length;
    const headers = message.headers.filter((h) => signedNames.has(h.name) && whole(h.name))
      .map((h): [string, string] => [h.name, Buffer.from(h.value, "latin1").toString("utf8")]);
    return { ok: true, mail: {
      from, signedBy: sig.domain, messageId, date: new Date(at).toISOString(),
      subject: Buffer.from(value("subject"), "latin1").toString("utf8"), headers, body: message.body.toString("utf8"),
    } };
  }
  return no(unavailable ? "email_check_unavailable" : "email_signature_invalid");
}
