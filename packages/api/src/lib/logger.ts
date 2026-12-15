import pino from "pino";
import { errorForLog } from "./error-log";

/**
 * Serializers shared by the app logger (and its tests). `err` (and `error`) carry
 * the thrown object; a ZodError is reduced to field names + codes and a Prisma
 * error to its type/code/field names, so a validation or database failure can
 * never write the rejected value into the log (M-35, BRA-205). See error-log.ts.
 */
const serializeError = (e: unknown) => scrub(errorForLog(e), 6);

export const logSerializers: pino.LoggerOptions["serializers"] = {
  err: serializeError,
  // Some call sites use `error:` for the thrown object; strings pass through unchanged.
  error: serializeError,
};

const MASK = "[email]";
const LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
// Sticky: matched at index 0 of a bounded slice after "@"; takes the longest valid
// address prefix, so trailing text (".thanks", "-<uuid>", "...") never un-masks it.
const DOMAIN_RE = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/y;
const MAX_DOMAIN_CHARS = 254;
const MAX_SCAN_CHARS = 64 * 1024;
const DOMAIN_CHAR = /[A-Za-z0-9.-]/;

/**
 * Start index of an address fragment that ends exactly at the end of `head`
 * (local part, "@", domain start with or without dots), or -1. Linear: one
 * forward-bounded look for the "@", then one backward run over the local part.
 */
function partialAddressStart(head: string): number {
  let at = head.length;
  const floor = Math.max(0, head.length - MAX_DOMAIN_CHARS - 1);
  while (at > floor && DOMAIN_CHAR.test(head[at - 1])) at--;
  if (at <= floor || head[at - 1] !== "@") return -1;
  const atIdx = at - 1;
  let start = atIdx;
  while (start > 0 && LOCAL_CHAR.test(head[start - 1])) start--;
  return start < atIdx ? start : -1;
}
const TRUNCATED = "…[truncated]";

/**
 * Replace e-mail shaped substrings. Applied to messages and string values (YENI-20).
 *
 * Anchored on each "@" and expanding a bounded distance (local part 64, domain
 * slice 254 chars) instead of one global regex: a regex retried from every start
 * position over a long run of address characters is quadratic, this is linear
 * in the input length. Text beyond the scan cap is never written in the clear:
 * the first 64 KB is masked, the rest is dropped and a marker appended.
 */
export function maskEmails(value: string): string {
  if (value.length > MAX_SCAN_CHARS) {
    // The cut can land inside an address whose domain has no dot yet ("user@exam"),
    // which the scan below would leave in the clear: mask such a fragment as one address.
    const head = value.slice(0, MAX_SCAN_CHARS);
    const fragStart = partialAddressStart(head);
    if (fragStart >= 0) return maskEmails(head.slice(0, fragStart)) + MASK + TRUNCATED;
    return maskEmails(head) + TRUNCATED;
  }
  if (!value.includes("@")) return value;
  let out = "";
  let last = 0;
  let at = value.indexOf("@");
  while (at !== -1) {
    let start = at;
    while (start > last && LOCAL_CHAR.test(value[start - 1])) start--;
    let len = 0;
    if (start < at) {
      DOMAIN_RE.lastIndex = 0;
      const m = DOMAIN_RE.exec(value.slice(at + 1, at + 1 + MAX_DOMAIN_CHARS));
      if (m) len = m[0].length;
    }
    if (len > 0) {
      const end = at + 1 + len;
      out += value.slice(last, start) + MASK;
      last = end;
      at = value.indexOf("@", end);
    } else {
      at = value.indexOf("@", at + 1);
    }
  }
  return out + value.slice(last);
}
function isPlain(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Walk plain objects and arrays. An Error (under any key) is reduced to its
 * log-safe shape first. Other class instances (Date, Map, http.ServerResponse)
 * are returned as-is so their own serializer/toJSON still runs; copying them
 * into a plain object would drop prototype getters (e.g. `res.statusCode`).
 * An object below the depth limit becomes a placeholder, never unscrubbed text.
 */
const DEPTH_LIMIT = "[depth-limit]";
function scrub(value: unknown, depth: number): unknown {
  if (typeof value === "string") return maskEmails(value);
  if (value === null || typeof value !== "object") return value;
  if (depth <= 0) return value instanceof Date ? value : DEPTH_LIMIT;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth - 1));
  if (value instanceof Error) return scrub(errorForLog(value), depth - 1);
  if (!isPlain(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrub(v, depth - 1);
  return out;
}

/** These keys, at the top level or up to three levels deep, are replaced regardless of value (YENI-20). */
const SENSITIVE_KEYS = [
  "originalTransactionId", "email", "password", "token", "accessToken", "refreshToken", "idToken", "authorization", "cookie", "secret", "apiKey",
];
export const logRedactPaths: string[] = SENSITIVE_KEYS.flatMap((k) => [k, `*.${k}`, `*.*.${k}`, `*.*.*.${k}`]);

export const logOptions: pino.LoggerOptions = {
  level: process.env.LOG_LEVEL ?? "debug",
  serializers: logSerializers,
  redact: { paths: logRedactPaths, censor: "[redacted]" },
  formatters: {
    // Remaining e-mail shaped strings (free text, ids, nested values) are masked.
    log: (obj) => scrub(obj, 6) as Record<string, unknown>,
  },
  hooks: {
    logMethod(args, method) {
      // Format arguments (%j/%o/%s) follow the message: from args[1] for a plain message,
      // from args[2] when args[0] is the merge object (scrubbed by formatters.log).
      const firstFmt = typeof args[0] === "string" ? 1 : 2;
      const masked = args.map((a, i) =>
        typeof a === "string" ? maskEmails(a) : i >= firstFmt && typeof a === "object" && a !== null ? scrub(a, 6) : a);
      return method.apply(this, masked as Parameters<typeof method>);
    },
  },
};

export const logger = pino({
  ...logOptions,
  transport:
    process.env.NODE_ENV === "development"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
});
