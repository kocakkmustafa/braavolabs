/**
 * Sentry error reporting (OPS-NEW-003 launch blocker).
 *
 * Wires @sentry/node so any uncaught exception, unhandled promise rejection,
 * and explicit `captureException()` call lands in the Sentry project pointed
 * to by `SENTRY_DSN`. When the env var is not set we no-op — local dev and
 * the test runner don't need the SDK active.
 *
 * Initialization MUST happen before the rest of the app loads so the
 * Sentry instrumentation can patch the http/express modules. See index.ts.
 */

import * as Sentry from "@sentry/node";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { AppError } from "../middleware/error";
import { isRequestId } from "../middleware/requestId";
import { safeExceptionValue } from "./error-log";
import { resolveSentryRelease } from "./release-info";

let initialized = false;
let unreadablePayloadCount = 0;

/** Payload-free readback for telemetry suppressed at the credential boundary. */
export function getSentryRedactionStats(): { unreadablePayloadCount: number } {
  return { unreadablePayloadCount };
}

const SENTRY_REDACTED = "[REDACTED]";
const SENTRY_REDACTION_REASON_KEY = "sentry.redaction_reason";
const SENTRY_UNREADABLE_REASON = "unreadable-payload";
const MIN_PROPAGATED_SECRET_LENGTH = 8;

/**
 * Sentry receives richer data than the application logger: request bodies,
 * exception strings, breadcrumbs and tracing spans can all contain the same
 * store credential. Keep the key list compact and credential-only so useful
 * operational context survives the scrub.
 */
const SENSITIVE_KEY_NAMES = new Set([
  "xbraavopairinghandle",
  "qrtext",
  "authorization",
  "cookie",
  "setcookie",
  "xbraavocaller",
  "apikey",
  "xapikey",
  "xhealthprobekey",
  "password",
  "passwordhash",
  "token",
  "accesstoken",
  "refreshtoken",
  "receipt",
  "receiptdata",
  "purchasetoken",
  "originaltransactionid",
  "privatekey",
  "sharedsecret",
  "clientsecret",
  "credential",
  "credentials",
  "serviceaccount",
  "serviceaccountjson",
  "googleplayserviceaccountjson",
  "patches", // BRA-P2-02e worktree plan bodies (file contents)
]);

const SENSITIVE_KEY_SUFFIXES = [
  "authorization",
  "cookie",
  "apikey",
  "token",
  "receipt",
  "purchasetoken",
  "originaltransactionid",
  "privatekey",
  "sharedsecret",
  "clientsecret",
  "credentials",
  "serviceaccount",
  "serviceaccountjson",
  // Webhook signature headers of every provider (OTO-09 b).
  "signature",
  "signature256",
  "signaturev3",
  "hmacsha256",
];

const INLINE_CREDENTIAL_KEY =
  "(?:receipt(?:[_-]?data)?|purchase[_-]?token|original[_-]?transaction[_-]?id|private[_-]?key|" +
  "service[_-]?account(?:[_-]?json)?|google[_-]?play[_-]?service[_-]?account[_-]?json|" +
  "access[_-]?token|refresh[_-]?token|api[_-]?key|shared[_-]?secret|client[_-]?secret|" +
  "x[_-]?braavo[_-]?pairing[_-]?handle|qr[_-]?text|authorization|password)";

const DOUBLE_QUOTED_INLINE_CREDENTIAL = new RegExp(
  `(["']?${INLINE_CREDENTIAL_KEY}["']?\\s*[:=]\\s*)"([^"]*)"`,
  "gi",
);
const SINGLE_QUOTED_INLINE_CREDENTIAL = new RegExp(
  `(["']?${INLINE_CREDENTIAL_KEY}["']?\\s*[:=]\\s*)'([^']*)'`,
  "gi",
);
const UNQUOTED_INLINE_CREDENTIAL = new RegExp(
  `(["']?${INLINE_CREDENTIAL_KEY}["']?\\s*[:=]\\s*)([^\\s,}&#"']+)`,
  "gi",
);
const URL_QUERY_CREDENTIAL = new RegExp(
  `((?:^|[?&])${INLINE_CREDENTIAL_KEY}=)([^&#\\s"']*)`,
  "gi",
);

/** Provider API paths whose final component is itself a store credential. */
const PROVIDER_URL_CREDENTIALS = [
  /(\/inApps\/v1\/subscriptions\/)([^/?#:'"\\\s,)}\]]+)/gi,
  /(\/purchases\/subscriptionsv2\/tokens\/)([^/?#:'"\\\s,)}\]]+)/gi,
  /(\/purchases\/subscriptions\/[^/?#'"\\\s]+\/tokens\/)([^/?#:'"\\\s,)}\]]+)/gi,
] as const;

function normalizedCredentialKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function isSensitiveField(key: string, value: unknown): boolean {
  const normalized = normalizedCredentialKey(key);
  return (
    // The SDK can snapshot raw headers before Express assigns req.id.
    (normalized.endsWith("xrequestid") && !isRequestId(value)) ||
    SENSITIVE_KEY_NAMES.has(normalized) ||
    SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
}

function addPropagatedSecret(secrets: Set<string>, candidate: unknown): void {
  if (typeof candidate !== "string" || candidate.length < MIN_PROPAGATED_SECRET_LENGTH) return;
  secrets.add(candidate);

  // A URL may contain an encoded copy while an exception contains the decoded
  // value (or vice versa). Retain both forms without logging either one.
  try {
    const decoded = decodeURIComponent(candidate);
    if (decoded.length >= MIN_PROPAGATED_SECRET_LENGTH) secrets.add(decoded);
  } catch {
    // A malformed percent escape is still redacted in its original form.
  }
}

function collectAllStringLeaves(
  value: unknown,
  secrets: Set<string>,
  seen: WeakSet<object>,
): void {
  if (typeof value === "string") {
    addPropagatedSecret(secrets, value);
    return;
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    collectAllStringLeaves(nested, secrets, seen);
  }
}

function collectCredentialsFromString(value: string, secrets: Set<string>): void {
  for (const pattern of PROVIDER_URL_CREDENTIALS) {
    for (const match of value.matchAll(pattern)) addPropagatedSecret(secrets, match[2]);
  }
  for (const pattern of [
    DOUBLE_QUOTED_INLINE_CREDENTIAL,
    SINGLE_QUOTED_INLINE_CREDENTIAL,
    UNQUOTED_INLINE_CREDENTIAL,
    URL_QUERY_CREDENTIAL,
  ]) {
    for (const match of value.matchAll(pattern)) addPropagatedSecret(secrets, match[2]);
  }
  for (const match of value.matchAll(/\bBearer\s+([^\s,"'}]+)/gi)) {
    addPropagatedSecret(secrets, match[1]);
  }
}

function collectSentryCredentials(
  value: unknown,
  secrets: Set<string>,
  seen: WeakSet<object>,
): void {
  if (typeof value === "string") {
    collectCredentialsFromString(value, secrets);
    return;
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    if (typeof value[0] === "string" && isSensitiveField(value[0], value[1])) {
      collectAllStringLeaves(value[1], secrets, new WeakSet());
    }
    for (const nested of value) collectSentryCredentials(nested, secrets, seen);
    return;
  }

  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveField(key, nested)) collectAllStringLeaves(nested, secrets, new WeakSet());
    collectSentryCredentials(nested, secrets, seen);
  }
}

function redactCredentialString(value: string, secrets: Set<string>): string {
  let scrubbed = value;

  // Longest-first prevents a short credential that is a prefix of another
  // from leaving a credential suffix behind.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    scrubbed = scrubbed.split(secret).join(SENTRY_REDACTED);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) scrubbed = scrubbed.split(encoded).join(SENTRY_REDACTED);
  }

  for (const pattern of PROVIDER_URL_CREDENTIALS) {
    scrubbed = scrubbed.replace(pattern, `$1${SENTRY_REDACTED}`);
  }
  scrubbed = scrubbed
    .replace(URL_QUERY_CREDENTIAL, `$1${SENTRY_REDACTED}`)
    .replace(DOUBLE_QUOTED_INLINE_CREDENTIAL, `$1"${SENTRY_REDACTED}"`)
    .replace(SINGLE_QUOTED_INLINE_CREDENTIAL, `$1'${SENTRY_REDACTED}'`)
    .replace(UNQUOTED_INLINE_CREDENTIAL, `$1${SENTRY_REDACTED}`)
    .replace(/(\bBearer\s+)[^\s,"'}]+/gi, `$1${SENTRY_REDACTED}`)
    .replace(
      /-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+)?PRIVATE KEY-----/g,
      SENTRY_REDACTED,
    );
  return scrubbed;
}

function scrubSentryValue(
  value: unknown,
  secrets: Set<string>,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") return redactCredentialString(value, secrets);
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);

  if (Array.isArray(value)) {
    if (typeof value[0] === "string" && isSensitiveField(value[0], value[1]) && value.length > 1) {
      value[1] = SENTRY_REDACTED;
    }
    for (let index = 0; index < value.length; index += 1) {
      value[index] = scrubSentryValue(value[index], secrets, seen);
    }
    return value;
  }

  const record = value as Record<string, unknown>;
  for (const [key, nested] of Object.entries(record)) {
    record[key] = isSensitiveField(key, nested)
      ? SENTRY_REDACTED
      : scrubSentryValue(nested, secrets, seen);
  }
  return value;
}

/** Detach SDK payloads before redaction; never execute payload accessors. */
function snapshotSentryValue(
  value: unknown,
  seen: WeakMap<object, unknown>,
  state: { unreadable: boolean },
): unknown {
  if (typeof value === "function") {
    state.unreadable = true;
    return SENTRY_REDACTED;
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);

  try {
    const snapshot: Record<string, unknown> | unknown[] = value instanceof Date
      ? new Date(Date.prototype.getTime.call(value)) as unknown as Record<string, unknown>
      : Array.isArray(value) ? [] : {};
    seen.set(value, snapshot);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!descriptor.enumerable) continue;
      // The SDK runs span hooks before the transaction hook. Preserve the
      // placeholder's taint through its child/root span conversion, since a
      // credential from the original accessor may also appear in outer text.
      if (key === SENTRY_REDACTION_REASON_KEY && "value" in descriptor &&
          descriptor.value === SENTRY_UNREADABLE_REASON) state.unreadable = true;
      // Accessors may throw, change between reads, or expose untrusted values.
      // Retain the key, but emit neither the accessor nor its exception.
      if (!("value" in descriptor)) state.unreadable = true;
      const nested = "value" in descriptor
        ? snapshotSentryValue(descriptor.value, seen, state)
        : SENTRY_REDACTED;
      Object.defineProperty(snapshot, key, {
        value: nested, enumerable: true, writable: true, configurable: true,
      });
    }
    return snapshot;
  } catch {
    // An unreadable object (for example a revoked proxy) must not escape raw.
    state.unreadable = true;
    return SENTRY_REDACTED;
  }
}

// The SDK may retain copies in exception text, keys and nested span data.
// Exclude the whole detached payload when a Slack or Telegram request is identifiable.
function decodeAscii(value: string): string {
  return value.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function hasChannelRoute(value: string): boolean {
  // telegram/v1, not telegram: errors with a stack frame in modules/telegram must still be reported.
  return /\/(?:slack|telegram\/v1)(?:[/?#\s"']|$)/i.test(decodeAscii(value));
}

function hasOAuthQuery(query: unknown): boolean {
  const names = new Set<string>();
  if (typeof query === "string") {
    for (const match of decodeAscii(query).matchAll(/(?:^|[?&])(code|state|ticket)=/gi)) {
      names.add(match[1]!.toLowerCase());
    }
  } else if (Array.isArray(query)) {
    for (const pair of query) {
      if (Array.isArray(pair) && typeof pair[0] === "string") names.add(decodeAscii(pair[0]).toLowerCase());
    }
  } else if (query && typeof query === "object") {
    for (const key of Object.keys(query)) names.add(decodeAscii(key).toLowerCase());
  }
  // A lone state or code is common in unrelated API diagnostics.
  return names.has("ticket") || (names.has("code") && names.has("state"));
}

function containsSlackData(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === "string") {
    return hasChannelRoute(value) || /x[-_]slack[-_]signature|\bevent_callback\b/i.test(value)
      || (value.includes("=") && hasOAuthQuery(value));
  }
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  for (const [key, nested] of Object.entries(value)) {
    // The SDK replaces child and root spans before processing the transaction.
    if (key === SENTRY_REDACTION_REASON_KEY && nested === "slack") return true;
    const field = normalizedCredentialKey(key);
    if (field.endsWith("xslacksignature") || hasChannelRoute(key)) return true;
    if (field === "event" && nested && typeof nested === "object" && Object.hasOwn(nested, "text")) return true;
    if (["query", "querystring", "urlquery", "httpquery"].includes(field) && hasOAuthQuery(nested)) return true;
    if (containsSlackData(nested, seen)) return true;
  }
  return false;
}

function scrubSentryPayload<T>(payload: T, onSlack?: () => void): T | null {
  const state = { unreadable: false };
  const snapshot = snapshotSentryValue(payload, new WeakMap(), state);
  // A skipped accessor may be the only source of a credential also copied
  // into message/exception/span text or keys. We cannot identify it without
  // executing untrusted code, so none of this payload may leave the boundary.
  if (state.unreadable) {
    unreadablePayloadCount += 1;
    return null;
  }
  if (containsSlackData(snapshot)) {
    onSlack?.();
    return null;
  }
  const secrets = new Set<string>();
  collectSentryCredentials(snapshot, secrets, new WeakSet());
  return scrubSentryValue(snapshot, secrets, new WeakSet()) as T;
}

/**
 * Validation and database errors echo the rejected value in their message
 * (BRA-205): reduce those exception values to a safe form. Runs after the
 * credential scrub, on the detached snapshot it returns.
 */
function redactExceptionValues<T>(event: T | null): T | null {
  const values = (event as { exception?: { values?: Array<{ type?: unknown; value?: unknown }> } } | null)
    ?.exception?.values;
  if (Array.isArray(values)) {
    for (const v of values) {
      if (v && typeof v === "object") v.value = safeExceptionValue(v.type, v.value);
    }
  }
  return event;
}

const CREDENTIAL_BEARING_IAP_ROUTE =
  /\/(?:api\/v1\/)?billing\/iap\/(?:restore-owned|verify|manual-reviews\/[^/?#\s]+\/decide)(?:[/?#\s]|$)/i;

// KOD-07: the body is a person's plan or spec, stored for minutes only. It never leaves with a trace or an error.
// BIL-02: neither does a picture of a person's window (`/seen`, and the one for the phone).
const PRIVATE_BODY_ROUTE = /\/artifact-review\/|\/approval-frames\/|\/assignments\/[^/?#\s]+\/seen(?:[/?#\s]|$)/i;

function isSensitiveTrace(samplingContext: {
  name?: unknown;
  normalizedRequest?: { url?: unknown };
  attributes?: Record<string, unknown>;
}): boolean {
  const attributes = samplingContext.attributes;
  const candidates = [
    samplingContext.name,
    samplingContext.normalizedRequest?.url,
    attributes?.["http.route"],
    attributes?.["http.target"],
    attributes?.["http.url"],
    attributes?.["url.path"],
    attributes?.["url.full"],
  ];
  return candidates.some(
    (candidate) => typeof candidate === "string" && (CREDENTIAL_BEARING_IAP_ROUTE.test(candidate) || PRIVATE_BODY_ROUTE.test(candidate) || hasChannelRoute(candidate)),
  );
}

/**
 * Client-caused errors (4xx) are not server bugs — a caller sending malformed
 * JSON, a failed Zod validation, an oversized body, or a CORS rejection should
 * return a 4xx, not page ops. Capturing them floods Sentry with noise (e.g.
 * `SyntaxError: ... is not valid JSON` from bad request bodies). Mirror the
 * classification in middleware/error.ts so only genuine 5xx reach Sentry.
 */
function isClientError(err: unknown): boolean {
  if (err instanceof AppError) return err.statusCode >= 400 && err.statusCode < 500;
  if (err instanceof ZodError) return true; // → 400 validation error
  if (err instanceof SyntaxError) return true; // malformed JSON request body → 400
  const e = (err ?? {}) as { type?: string; statusCode?: number; message?: string };
  if (typeof e.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500) return true;
  if (
    e.type === "entity.parse.failed" ||
    e.type === "entity.too.large" ||
    e.type === "charset.unsupported"
  ) {
    return true;
  }
  if (typeof e.message === "string" && e.message.includes("CORS")) return true;
  return false;
}

export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) {
    // Silent no-op — keeps local dev frictionless. Production deploys MUST
    // set SENTRY_DSN; the launch checklist (README) flags this.
    return;
  }
  if (initialized) return;

  const traceSampleRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? "0.05");

  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? "development",
    release: resolveSentryRelease(),
    // Sample 100% of errors. Sample traces sparingly (5%) — they're cheap
    // per event but add up under load. Slack, Telegram and credential-bearing IAP routes are
    // never traced because sampling happens before the final scrub hooks.
    tracesSampler(samplingContext) {
      if (isSensitiveTrace(samplingContext)) return 0;
      return samplingContext.inheritOrSampleWith(traceSampleRate);
    },
    sendDefaultPii: false,
    beforeSend(event) {
      const safe = redactExceptionValues(scrubSentryPayload(event)); // a detached copy
      if (safe?.request && PRIVATE_BODY_ROUTE.test(String(safe.request.url))) delete safe.request.data;
      return safe;
    },
    beforeBreadcrumb(breadcrumb) {
      return scrubSentryPayload(breadcrumb);
    },
    beforeSendTransaction(event) {
      return scrubSentryPayload(event);
    },
    beforeSendSpan(span) {
      // Unlike the other hooks, this SDK hook cannot return null. Emit a
      // schema-valid zero-duration placeholder containing no original data.
      let reason = SENTRY_UNREADABLE_REASON;
      return scrubSentryPayload(span, () => { reason = "slack"; }) ?? {
        span_id: "0000000000000001",
        trace_id: "00000000000000000000000000000001",
        start_timestamp: 0,
        timestamp: 0,
        description: SENTRY_REDACTED,
        data: { [SENTRY_REDACTION_REASON_KEY]: reason },
      };
    },
  });
  initialized = true;
}

export function isSentryEnabled(): boolean {
  return initialized;
}

/**
 * Express middleware that captures errors thrown by downstream handlers.
 * Mount BEFORE the application's error handler so Sentry sees the error
 * before the handler responds and resets the request context.
 */
export const sentryRequestHandler: RequestHandler = (req, _res, next) => {
  if (!initialized) return next();
  Sentry.withScope((scope) => {
    scope.setTag("requestId", isRequestId(req.id) ? req.id : "unknown");
    scope.setTag("path", req.path);
    next();
  });
};

export const sentryErrorHandler: ErrorRequestHandler = (err, _req, _res, next) => {
  if (initialized && !isClientError(err)) {
    Sentry.captureException(err);
  }
  next(err);
};

/** Re-export captureException so callers don't need to import @sentry/node directly. */
export const captureException = (err: unknown, context?: Record<string, unknown>): void => {
  if (!initialized) return;
  if (context) {
    Sentry.withScope((scope) => {
      for (const [key, value] of Object.entries(context)) {
        scope.setExtra(key, value as never);
      }
      Sentry.captureException(err);
    });
  } else {
    Sentry.captureException(err);
  }
};
