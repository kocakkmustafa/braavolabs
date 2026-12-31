/**
 * Account mail through the Gmail API of a Google Workspace (ACCOUNT_MAIL_PROVIDER=google, docs/account-mail.md).
 * Only `sendEmail` sends through it, and only for the account kinds of its table: the mails leave through a person's
 * own mailbox and share its daily limit.
 *
 * The key, the access token, the address and Google's own sentences get into no error and no log line.
 */
import { createHmac, randomUUID, sign } from "node:crypto";
import { isDeniedBeforeSend } from "../lib/egress-rules";
import { EmailSendError, NOTHING_LEFT } from "./email-providers";

/** The one permission: sending. It reads no mail. */
const SCOPE = "https://www.googleapis.com/auth/gmail.send";
/** Fixed here: the key file names an address too, but a changed file must not send the signed statement elsewhere. */
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const SENDER_NAME = "Braavolabs";
const TOKEN_TIMEOUT_MS = 5_000;
const COUNT_TIMEOUT_MS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ACCOUNT = /^[A-Za-z0-9._-]{1,100}@[A-Za-z0-9.-]{1,150}\.gserviceaccount\.com$/;
/** One plain address: no list, no name, nothing that starts another header. */
const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z0-9-]{2,63}$/;

interface Settings { account: string; keyId: string; privateKey: string; user: string; from: string }

function keyFile(text: string): Pick<Settings, "account" | "keyId" | "privateKey"> | undefined {
  try {
    const file = JSON.parse(Buffer.from(text, "base64").toString("utf8")) as Record<string, unknown> | null;
    const { type, client_email: account, private_key_id: keyId, private_key: privateKey } = file ?? {};
    if (type !== "service_account" || typeof account !== "string" || !ACCOUNT.test(account)
      || typeof keyId !== "string" || !/^[\w-]{1,100}$/.test(keyId)
      || typeof privateKey !== "string" || !privateKey.includes("PRIVATE KEY")) return undefined;
    return { account, keyId, privateKey };
  } catch {
    return undefined; // The error of JSON.parse quotes the text.
  }
}

/** The settings, or the names of those that are missing or unusable. Never a value. */
export function googleMailSetup(): { settings?: Settings; missing: string[]; invalid: string[] } {
  const read = (name: string) => process.env[name]?.trim() ?? "";
  const names = ["ACCOUNT_MAIL_GOOGLE_KEY", "ACCOUNT_MAIL_GOOGLE_USER", "ACCOUNT_MAIL_GOOGLE_FROM"];
  const [text = "", user = "", from = ""] = names.map(read);
  const key = keyFile(text);
  const usable = [!!key, ADDRESS.test(user), ADDRESS.test(from)];
  const missing = names.filter(name => !read(name));
  const invalid = names.filter((name, i) => read(name) && !usable[i]);
  return key && !missing.length && !invalid.length ? { settings: { ...key, user, from }, missing, invalid } : { missing, invalid };
}

// ── The daily number ──

const DEFAULT_CAP = 200;
const MAX_CAP = 1000;
const COUNT_KEY = "account-mail:google:day";
/**
 * These three can be asked for by anybody, again and again. They may fill the day only up to a part of it, so that a
 * flood of sign-ups leaves room for resets, and a flood of resets leaves room for the mails a signed-in person waits for.
 */
const PART_OF_THE_DAY: Record<string, number> = { welcome: 0.6, verify: 0.6, reset: 0.85 };
/** And one address gets each of these three at most so often in 24 hours, whoever asks. */
const PER_ADDRESS = 10;
/**
 * A reset is spread over the day. An address gets two at once, then one when its last is four hours old: at most seven in
 * 24 hours, so nobody can use up the resets of another person for longer than that. And from this part of the day on only
 * addresses that had none in the last 24 hours get one, so that repeats leave room for a person who asks for the first time.
 */
const RESET = { atOnce: 2, pauseMs: 4 * 60 * 60 * 1000, repeats: 0.7 };

/**
 * Codes for connecting a computer have a part of their own, counted by itself: they are never held back by a flood of
 * sign-ups, and however many are asked for, the rest of the day stays for the other mails. How many one person and one
 * login get is counted where the code is made (modules/run/enrollment-code.ts).
 */
const OWN_PART: Record<string, number> = { connect: 0.3 };

/** For any 24 hours, as Google counts. A value that is not a whole number from 1 to 1000 is the default. */
export function googleMailCap(): number {
  const value = Number(process.env.ACCOUNT_MAIL_DAILY_CAP?.trim() || DEFAULT_CAP);
  return Number.isInteger(value) && value >= 1 && value <= MAX_CAP ? value : DEFAULT_CAP;
}

let lastCount: number | null = null;
/** For the operator: the number after the newest attempt of this process, null before the first. */
export function googleMailDay(): { cap: number; used: number | null } {
  return { cap: googleMailCap(), used: lastCount };
}

/**
 * KEYS: the day, and the address (or the kind, where it has a part of its own).
 * ARGV: start of the 24 hours, now, limit, id, most for the second key, how many at once, pause after them, limit for a repeat.
 */
const CLAIM = `redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
local n = redis.call('ZCARD', KEYS[1])
local own = redis.call('ZCARD', KEYS[2])
if n >= tonumber(own > 0 and ARGV[8] or ARGV[3]) then return {0, n} end
if own >= tonumber(ARGV[5]) then return {-1, n} end
if own >= tonumber(ARGV[6]) then
  local last = redis.call('ZRANGE', KEYS[2], -1, -1, 'WITHSCORES')
  if tonumber(ARGV[2]) - tonumber(last[2]) < tonumber(ARGV[7]) then return {-1, n} end
end
for i = 1, 2 do
  redis.call('ZADD', KEYS[i], ARGV[2], ARGV[4])
  redis.call('PEXPIRE', KEYS[i], ${DAY_MS})
end
return {1, n + 1}`;

/** The address is not readable in the name of its counter. What stands behind a plus sign is the same mailbox. */
function addressKey(secret: string, kind: string, to: string): string {
  const mailbox = to.trim().toLowerCase().replace(/\+[^@]*(?=@)/, "");
  const mark = createHmac("sha256", secret).update(`account-mail\n${mailbox}`).digest("hex").slice(0, 32);
  return `account-mail:google:to:${kind}:${mark}`;
}

/** Redis holds commands back while it is away, so a silent one counts as "cannot be counted". */
async function counted<T>(command: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("late")), COUNT_TIMEOUT_MS); });
  try {
    return await Promise.race([command, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Takes one place of the day. Returns the way to give it back when nothing left. */
async function takePlace(kind: string, to: string): Promise<() => Promise<void>> {
  const cap = googleMailCap();
  // Loaded here, so that the templates can be read without a server around them.
  const [{ redis }, { env }] = await Promise.all([import("../lib/redis"), import("../config/env")]);
  const part = PART_OF_THE_DAY[kind];
  const share = (of?: number) => of ? Math.max(1, Math.floor(cap * of)) : cap;
  const own = OWN_PART[kind];
  const most = own ? share(own) : part ? PER_ADDRESS : MAX_CAP;
  const rule = kind === "reset" ? [RESET.atOnce, RESET.pauseMs, share(RESET.repeats)] : [most, 0, share(part)];
  const keys = [COUNT_KEY, own ? `account-mail:google:kind:${kind}` : addressKey(env.JWT_SECRET, kind, to)] as const;
  const id = randomUUID();
  const now = Date.now();
  const remove = async (): Promise<void> => {
    const [removed] = await Promise.all(keys.map(key => redis.zrem(key, id)));
    if (removed) lastCount = Math.max(0, (lastCount ?? 1) - 1);
  };
  const claim = redis.eval(CLAIM, 2, ...keys, now - DAY_MS, now, share(part), id, most, ...rule) as Promise<[number, number]>;
  let answer: [number, number];
  try {
    answer = await counted(claim);
  } catch {
    // Redis may still count it when it is back. This mail never left, so its place is given back then.
    void claim.then(remove).catch(() => undefined);
    throw new EmailSendError("cap_unknown", "The daily number of account mails cannot be read; nothing is sent");
  }
  lastCount = Number(answer[1]);
  if (Number(answer[0]) === -1 && own) throw new EmailSendError("daily_cap", "The part of the day for this kind of account mail is used up; nothing is sent");
  if (Number(answer[0]) === -1) throw new EmailSendError("address_cap", "The address had enough of these mails for now; nothing is sent");
  if (Number(answer[0]) !== 1) throw new EmailSendError("daily_cap", "The daily number of account mails is used up; nothing is sent");
  return () => counted(remove()).catch(() => undefined);
}

// ── The mail ──

/** Words in a header (RFC 2047): in pieces of whole characters, one per line. 39 bytes keep the first line within 76. */
function headerWords(value: string): string {
  if (/^[A-Za-z0-9 ]{1,60}$/.test(value)) return value;
  const pieces: string[] = [];
  let piece = "";
  for (const character of value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")) {
    if (Buffer.byteLength(piece + character) > 39) {
      pieces.push(piece);
      piece = "";
    }
    piece += character;
  }
  return [...pieces, piece].map(part => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`).join("\r\n ");
}

/** A domain in other letters goes in its ASCII form, which is the same domain. */
function headerAddress(value: string): string {
  const [, name, domain] = /^([^@\s]+)@([\p{L}\p{M}\p{N}.-]+)$/u.exec(value.trim()) ?? [];
  let address = "";
  try {
    if (name && domain) address = `${name}@${new URL(`https://${domain}`).hostname}`;
  } catch { /* Refused below. */ }
  if (!ADDRESS.test(address)) throw new EmailSendError("bad_address", "The address cannot be used in a mail");
  return address;
}

interface GoogleMail { kind: string; to: string; subject: string; html: string; beforeSend?: () => Promise<unknown> }

/** The body goes as base64, so no line of it can be read as a header. */
function mimeMessage(from: string, mail: GoogleMail): string {
  return [
    `From: ${SENDER_NAME} <${from}>`,
    `To: ${headerAddress(mail.to)}`,
    `Subject: ${headerWords(mail.subject)}`,
    "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...(Buffer.from(mail.html).toString("base64").match(/.{1,76}/g) ?? []),
    "",
  ].join("\r\n");
}

/**
 * The welcome mail goes to an address that a stranger may have typed. In a mail from our own mailbox it repeats no typed
 * name: only the first letters of the address itself, one short word, and the name of the product for the workspace.
 */
export function namesFromAddress(to: string): { firstName: string; tenantName: string } {
  const [word] = /^[\p{L}\p{M}]{2,20}/u.exec(to.trim()) ?? [];
  return { firstName: word ?? SENDER_NAME, tenantName: SENDER_NAME };
}

// ── Google ──

/** A fixed word for a request without an answer. The error itself is dropped: the request it speaks of carries a secret. */
function silence(err: unknown): string {
  if (isDeniedBeforeSend(err)) return "egress_denied";
  const { name, cause } = (err ?? {}) as { name?: unknown; cause?: { code?: unknown } };
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const code = cause?.code;
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ECONNREFUSED" ? code : "no_answer";
}

let kept: { owner: string; token: string; until: number } | undefined;

export function resetGoogleMailForTests(): void {
  kept = undefined;
  lastCount = null;
}

/** Nothing of the mail has left here, so every reason starts with `token_`: a certain "not sent". */
async function accessToken(settings: Settings, signal: AbortSignal): Promise<string> {
  const owner = [settings.account, settings.keyId, settings.user].join("\n");
  if (kept?.owner === owner && Date.now() < kept.until) return kept.token;
  kept = undefined;
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const statement = `${part({ alg: "RS256", typ: "JWT", kid: settings.keyId })}.${part({
    iss: settings.account, sub: settings.user, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 600,
  })}`;
  let assertion: string;
  try {
    assertion = `${statement}.${sign("RSA-SHA256", Buffer.from(statement), settings.privateKey).toString("base64url")}`;
  } catch {
    throw new EmailSendError("token_bad_key", "The key of the account mail sender cannot sign");
  }
  let status = 0;
  let answer: { access_token?: unknown; expires_in?: unknown } = {};
  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      signal,
    });
    status = response.status;
    if (response.ok) answer = (await response.json() ?? {}) as typeof answer;
  } catch (err) {
    throw new EmailSendError(`token_${silence(err)}`, "Google gave no access token");
  }
  if (status < 200 || status > 299) throw new EmailSendError(`token_http_${status}`, "Google refused the access token");
  const { access_token: token, expires_in: seconds } = answer;
  // A token with a line break would be quoted by the error about a bad header.
  if (typeof token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(token) || typeof seconds !== "number" || !(seconds > 0)) {
    throw new EmailSendError("token_unreadable", "Google gave no usable access token");
  }
  // Not used in its last minute, so that it does not end on the way.
  kept = { owner, token, until: Date.now() + Math.min(seconds, 3600) * 1000 - 60_000 };
  return token;
}

/** One attempt, no retry and no other provider. Throws EmailSendError with a fixed word. */
export async function sendThroughGoogle(settings: Settings, mail: GoogleMail, timeoutMs = 15_000): Promise<string> {
  const raw = Buffer.from(mimeMessage(settings.from, mail)).toString("base64url");
  const giveBack = await takePlace(mail.kind, mail.to);
  try {
    const whole = AbortSignal.timeout(timeoutMs);
    const token = await accessToken(settings, AbortSignal.any([whole, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]));
    try {
      await mail.beforeSend?.();
    } catch {
      throw new EmailSendError("not_saved", "What the mail speaks of could not be saved; nothing is sent");
    }
    let response: Response;
    try {
      response = await fetch(SEND_URL, {
        method: "POST",
        redirect: "manual",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ raw }),
        signal: whole,
      });
    } catch (err) {
      throw new EmailSendError(silence(err), "No answer from Google about the mail");
    }
    if (!response.ok) {
      if (response.status === 401) kept = undefined; // The next mail asks for a new one.
      // 408 does not say whether the mail was taken.
      throw new EmailSendError(response.status === 408 ? "timeout" : `http_${response.status}`, "Google refused the mail");
    }
    const body = await response.json().catch(() => null) as { id?: unknown } | null;
    if (typeof body?.id !== "string" || !body.id) throw new EmailSendError("no_confirmation", "Google did not confirm the mail");
    return body.id;
  } catch (err) {
    if (err instanceof EmailSendError && NOTHING_LEFT.test(err.reason)) await giveBack();
    throw err;
  }
}
