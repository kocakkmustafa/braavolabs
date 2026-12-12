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

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const MASK = "[email]";

/** Replace e-mail shaped substrings. Applied to messages and string values (YENI-20). */
export function maskEmails(value: string): string {
  // Cheap guards first: no "@" means nothing to mask; a huge string is left
  // untouched rather than scanned, so a large payload can never stall the logger.
  if (value.length > MAX_SCAN_CHARS || !value.includes("@")) return value;
  return value.replace(EMAIL_RE, MASK);
}

const MAX_SCAN_CHARS = 64 * 1024;

function isPlain(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Walk plain objects and arrays only. Everything else (Date, Map, Error,
 * http.ServerResponse and other class instances) is returned as-is so its own
 * serializer/toJSON still runs; copying it into a plain object would drop its
 * prototype getters (e.g. `res.statusCode`).
 */
function scrub(value: unknown, depth: number): unknown {
  if (typeof value === "string") return maskEmails(value);
  if (depth <= 0 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth - 1));
  if (!isPlain(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrub(v, depth - 1);
  return out;
}

/** These keys, at the top level or up to three levels deep, are replaced regardless of value (YENI-20). */
const SENSITIVE_KEYS = [
  "email", "password", "token", "accessToken", "refreshToken", "idToken", "authorization", "cookie", "secret", "apiKey",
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
      const masked = args.map((a) => (typeof a === "string" ? maskEmails(a) : a));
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
