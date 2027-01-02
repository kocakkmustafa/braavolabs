import { logRedactPaths } from "./logger";

/**
 * Redaction for the pino-http access log. pino-http's own `redact` replaces the
 * logger-wide list instead of adding to it, so the two are merged here: the
 * general sensitive-key paths (email, password, tokens, authorization at any
 * of four depths) plus the request/response specific paths below.
 *
 * Defense-in-depth for credentials AND PII. The standard req serializer does
 * not write the body; the `req.body.*` paths are protective only (a custom
 * serializer or customProps could add it), while header paths are live.
 */
const httpSpecificPaths: string[] = [
      // Headers — both names + array-indexed access for the proxy paths
      // pino-http sometimes uses.
      // The validated ID is already logged as req.id.
      "req.headers['x-request-id']",
      "req.headers.authorization",
      "req.headers['x-braavo-pairing-handle']",
      "req.headers['x-braavo-caller']",
      "req.headers.cookie",
      "req.headers['x-api-key']",
      "req.headers['x-telegram-bot-api-secret-token']",
      "req.headers['x-health-probe-key']",
      "req.headers['stripe-signature']",
      "req.headers['x-webhook-signature']",
      // Provider-native webhook signatures (OTO-09 b): valid for up to 72 h with the same body.
      "req.headers['x-hub-signature-256']",
      "req.headers['x-shopify-hmac-sha256']",
      "req.headers['x-twilio-email-event-webhook-signature']",
      "req.headers['x-slack-signature']",
      "req.headers['x-twilio-signature']",
      "req.headers['x-hub-signature']",
      "req.headers['x-hubspot-signature-v3']",
      "req.headers['x-hubspot-signature']", // the older one, read as well (provider-signature.ts)
      "req.headers['typeform-signature']",
      "req.headers['calendly-webhook-signature']",
      "req.headers['x-mailchimp-signature']",
      // The voice webhooks sign the body only, without a time.
      "req.headers['x-vapi-signature']",
      "req.headers['x-braavo-voice-signature']",
      // The standing key of the benchmark worker.
      "req.headers['x-bench-worker-token']",
      "res.headers['set-cookie']",
      // Direct secret-carrying body fields.
      "req.body.password",
      "req.body.passwordHash",
      "req.body.token",
      "req.body.refreshToken",
      "req.body.accessToken",
      "req.body.apiKey",
      "req.body.encryptedApiKey",
      "req.body.receipt",
      // Wildcard-style globs catch *any* nested field whose key encodes
      // a secret — pino's redact accepts the `*` glob inside paths. The
      // earlier hand-rolled allowlist (req.body.user.email, contact.email
      // …) drifted out of sync every time a new endpoint added a sub-
      // object; the wildcards stay correct as the surface grows.
      "req.body.*.password",
      "req.body.*.passwordHash",
      "req.body.*.token",
      "req.body.*.refreshToken",
      "req.body.*.apiKey",
      "req.body.*.encryptedApiKey",
      "req.body.*.receipt",
      "req.body.*.email",
      "req.body.*.name",
      "req.body.*.phone",
      // BRA-P2-02e: worktree plan requests carry patch CONTENT and a work dir path (ADR-0008 "gozetim yok").
      "req.body.patches",
      "req.body.root",
      "req.body.subPath",
      // Credentials JSON blobs from integration save / settings save.
      "req.body.credentials",
      "req.body.credentials.*",
      "req.body.config",
      "req.body.config.*",
      // PII at the top level.
      "req.body.email",
      "req.body.name",
      "req.body.phone",
      // Query strings can carry secrets (one-time tokens, OAuth state /
      // exchange codes, reset tokens). Redact wholesale rather than
      // allowlist — easier to keep tight as routes grow.
      "req.query.token",
      "req.query.code",
      "req.query.state",
      "req.query.refreshToken",
      "req.query.accessToken",
      "req.query.apiKey",
];

export const httpLogRedact = {
  paths: [...logRedactPaths, ...httpSpecificPaths],
  censor: "[REDACTED]",
};

/** An address up to its path: nothing from the first "?" or "#" on. */
const upToPath = (address: unknown) => address === undefined ? undefined : String(address).replace(/[?#][\s\S]*$/, "");

/** A copy of the headers (the request and the response keep theirs) in which the named ones hold an address up to its path. */
function addressHeaders(headers: unknown, names: readonly string[]): unknown {
  if (typeof headers !== "object" || headers === null) return headers;
  return Object.fromEntries(Object.entries(headers).map(([name, value]) =>
    [name, names.includes(name.toLowerCase()) ? upToPath(value) : value]));
}

/** Request headers that hold an address: the page it came from, and the original address as a proxy passes it on. */
const requestAddressHeaders = [
  "referer", "referrer",
  "x-original-url", "x-original-uri", "x-original-request-uri", "x-request-uri", "x-rewrite-url",
  "x-forwarded-url", "x-forwarded-uri", "x-forwarded-path", "x-envoy-original-path",
];

/**
 * The request log writes the path. pino-http hands over what its standard serializers made of the request and the
 * response; every other field stays as it is, and the masks above still apply to the result.
 */
export const httpLogSerializers = {
  req({ query: _query, ...req }: Record<string, unknown>) {
    return { ...req, url: upToPath(req.url), headers: addressHeaders(req.headers, requestAddressHeaders) };
  },
  res(res: Record<string, unknown>) {
    return { ...res, headers: addressHeaders(res.headers, ["location", "content-location"]) };
  },
};
