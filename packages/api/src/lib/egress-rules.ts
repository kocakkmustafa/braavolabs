// BRA-504 / ONY-09. The single source of guarded external access rules.
//
// Rules are server-owned code. No connector registration, installation,
// audience, manifest, tool argument, tenant setting or model output can add,
// widen or alias one. A guarded request matches a rule only by the exact
// canonical URL, method and purpose; nothing is normalized on the way in.
//
// `providerProof` keeps real provider coverage separate from this table: a rule
// says where a guarded call may go, never that the provider behind it was
// verified live. Every rule is "none" until a dated live proof exists outside
// this code (see egress-rules.md).

export type EgressPurpose = "identity" | "probe" | "mcp";

export interface EgressRule {
  readonly id: string;
  readonly provider: "github";
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly purposes: readonly EgressPurpose[];
  readonly host: string;
  readonly port: number;
  readonly providerProof: "none";
}

/** Validates one rule. Exported only so the load-time checks are testable. */
export function defineEgressRule(spec: Omit<EgressRule, "host" | "port">): EgressRule {
  const url = new URL(spec.url);
  // Canonical, credential-free HTTPS only, so an exact string match is the
  // whole decision and the socket target equals the rule.
  if (url.href !== spec.url || url.protocol !== "https:" || url.username || url.password ||
      /[?#]/.test(spec.url) || url.port !== "" || spec.purposes.length === 0) {
    throw new Error(`Invalid egress rule ${spec.id}`);
  }
  return Object.freeze({ ...spec, purposes: Object.freeze([...spec.purposes]), host: url.hostname, port: 443 });
}

const RULES: readonly EgressRule[] = Object.freeze([
  defineEgressRule({
    id: "github.identity", provider: "github", url: "https://api.github.com/user",
    method: "GET", purposes: ["identity"], providerProof: "none",
  }),
  defineEgressRule({
    id: "github.mcp", provider: "github", url: "https://api.githubcopilot.com/mcp/",
    method: "POST", purposes: ["probe", "mcp"], providerProof: "none",
  }),
]);

if (new Set(RULES.map(r => r.id)).size !== RULES.length ||
    new Set(RULES.map(r => `${r.method} ${r.url}`)).size !== RULES.length) {
  throw new Error("Duplicate egress rule");
}

export function egressRules(): readonly EgressRule[] {
  return RULES;
}

export function egressRuleById(id: string): EgressRule {
  const found = RULES.find(r => r.id === id);
  if (!found) throw new Error(`Unknown egress rule ${id}`);
  return found;
}

/** Exact match only. Undefined means the guarded request is denied. */
export function egressRuleFor(purpose: EgressPurpose, target: unknown, method: unknown): EgressRule | undefined {
  if (typeof target !== "string" || typeof method !== "string") return undefined;
  return RULES.find(r => r.url === target && r.method === method && r.purposes.includes(purpose));
}

// ── Service rules: fixed provider destinations of the other outbound clients ──
//
// LLM, research, SSO, voice, media, push, email and billing clients call fixed
// provider APIs whose paths carry ids, models or query parameters, so these
// rules match an exact origin plus a path prefix and a method set. Like the
// exact rules above they are server-owned code: nothing a tenant, connector,
// model or argument supplies can add one. Tenant-chosen destinations (custom
// OpenAI-compatible base URLs, SSO issuers, external adapter base URLs,
// connector OAuth token and revoke endpoints, credential-free MCP discovery,
// research page fetches, custom voice endpoints) have no rule here on purpose.
// With EGRESS_RULES_ENFORCE on they need a destination the tenant's owner
// approved (tenant-egress-rules.ts); research page reads stay denied.

export type ServiceEgressPurpose =
  | "llm" | "research" | "sso" | "voice" | "media" | "messaging" | "push" | "email" | "billing";

export interface ServiceEgressRule {
  readonly id: string;
  readonly purpose: ServiceEgressPurpose;
  readonly origin: string;
  readonly pathPrefix: string;
  readonly methods: readonly ("GET" | "POST" | "DELETE")[];
  readonly providerProof: "none";
}

const UNSAFE_PATH = /%2f|%5c|%2e|\\/i;

/** Validates one service rule. Exported only so the load-time checks are testable. */
export function defineServiceEgressRule(spec: ServiceEgressRule): ServiceEgressRule {
  const origin = new URL(spec.origin);
  if (origin.origin !== spec.origin || origin.protocol !== "https:" || origin.port !== "" ||
      !spec.pathPrefix.startsWith("/") || spec.pathPrefix.length < 2 || spec.pathPrefix.endsWith("/") ||
      /[?#]/.test(spec.pathPrefix) || UNSAFE_PATH.test(spec.pathPrefix) ||
      spec.pathPrefix.split("/").some(s => s === "." || s === "..") ||
      new URL(spec.pathPrefix, spec.origin).pathname !== spec.pathPrefix ||
      spec.methods.length === 0) {
    throw new Error(`Invalid service egress rule ${spec.id}`);
  }
  return Object.freeze({ ...spec, methods: Object.freeze([...spec.methods]) });
}

const svc = (id: string, purpose: ServiceEgressPurpose, origin: string, pathPrefix: string,
  methods: readonly ("GET" | "POST" | "DELETE")[]) =>
  defineServiceEgressRule({ id, purpose, origin, pathPrefix, methods, providerProof: "none" });

const SERVICE_RULES: readonly ServiceEgressRule[] = Object.freeze([
  // LLM providers (services/ai-client.ts defaults, settings/provider-models.ts listing).
  svc("llm.anthropic", "llm", "https://api.anthropic.com", "/v1", ["GET", "POST"]),
  svc("llm.openai", "llm", "https://api.openai.com", "/v1", ["GET", "POST"]),
  svc("llm.mistral", "llm", "https://api.mistral.ai", "/v1", ["GET", "POST"]),
  svc("llm.groq", "llm", "https://api.groq.com", "/openai/v1", ["GET", "POST"]),
  svc("llm.openrouter", "llm", "https://openrouter.ai", "/api/v1", ["GET", "POST"]),
  svc("llm.deepseek", "llm", "https://api.deepseek.com", "/v1", ["GET", "POST"]),
  svc("llm.kimi", "llm", "https://api.moonshot.ai", "/v1", ["GET", "POST"]),
  svc("llm.qwen", "llm", "https://dashscope-intl.aliyuncs.com", "/compatible-mode/v1", ["GET", "POST"]),
  svc("llm.cerebras", "llm", "https://api.cerebras.ai", "/v1", ["GET", "POST"]),
  svc("llm.zhipu", "llm", "https://api.z.ai", "/api/paas/v4", ["GET", "POST"]),
  svc("llm.gemini", "llm", "https://generativelanguage.googleapis.com", "/v1beta/models", ["GET", "POST"]),
  // Research search APIs (modules/research/research.service.ts).
  svc("research.tavily", "research", "https://api.tavily.com", "/search", ["POST"]),
  svc("research.serper", "research", "https://google.serper.dev", "/search", ["POST"]),
  svc("research.brave", "research", "https://api.search.brave.com", "/res/v1/web/search", ["GET"]),
  // Platform SSO (modules/auth/auth.service.ts GitHub sign-in).
  svc("sso.github.token", "sso", "https://github.com", "/login/oauth/access_token", ["POST"]),
  svc("sso.github.user", "sso", "https://api.github.com", "/user", ["GET"]),
  // google-auth-library (auth.service.ts sign-in, billing/iap/google.ts): code
  // and service-account token exchange, and the ID token signing certificates.
  svc("sso.google.token", "sso", "https://oauth2.googleapis.com", "/token", ["POST"]),
  svc("sso.google.certs", "sso", "https://www.googleapis.com", "/oauth2/v1/certs", ["GET"]),
  // Sign in with Apple keys (jose remote JWKS uses the global fetch) and the
  // account-deletion token revocation (modules/user/apple-revocation.ts).
  svc("sso.apple.keys", "sso", "https://appleid.apple.com", "/auth/keys", ["GET"]),
  svc("sso.apple.token", "sso", "https://appleid.apple.com", "/auth/token", ["POST"]),
  svc("sso.apple.revoke", "sso", "https://appleid.apple.com", "/auth/revoke", ["POST"]),
  // Voice providers (modules/voice/providers).
  svc("voice.vapi", "voice", "https://api.vapi.ai", "/call", ["POST"]),
  svc("voice.retell", "voice", "https://api.retellai.com", "/create-phone-call", ["POST"]),
  // Media and paid tools (modules/media, modules/agent/registry.ts).
  svc("media.fal", "media", "https://fal.run", "/fal-ai", ["POST"]),
  svc("media.google-tts", "media", "https://texttospeech.googleapis.com", "/v1/text:synthesize", ["POST"]),
  svc("media.elevenlabs", "media", "https://api.elevenlabs.io", "/v1/text-to-speech", ["POST"]),
  svc("media.runway", "media", "https://api.dev.runwayml.com", "/v1/image_to_video", ["POST"]),
  svc("media.runway-tasks", "media", "https://api.dev.runwayml.com", "/v1/tasks", ["GET"]),
  // Slack app (modules/slack/provider.ts) and memory embeddings (packages/memory).
  svc("messaging.slack", "messaging", "https://slack.com", "/api", ["GET", "POST"]),
  svc("llm.voyage-embeddings", "llm", "https://api.voyageai.com", "/v1/embeddings", ["POST"]),
  // Push and email.
  svc("push.expo", "push", "https://exp.host", "/--/api/v2/push", ["POST"]),
  svc("email.sendgrid", "email", "https://api.sendgrid.com", "/v3/mail/send", ["POST"]),
  svc("email.resend", "email", "https://api.resend.com", "/emails", ["POST"]),
  svc("email.gmail", "email", "https://gmail.googleapis.com", "/gmail/v1/users/me/messages/send", ["POST"]),
  svc("email.postmark", "email", "https://api.postmarkapp.com", "/email", ["POST"]),
  // Store billing verification (modules/billing/iap).
  svc("billing.apple", "billing", "https://api.storekit.itunes.apple.com", "/inApps/v1", ["GET"]),
  svc("billing.apple-sandbox", "billing", "https://api.storekit-sandbox.itunes.apple.com", "/inApps/v1", ["GET"]),
  // Seats of a Team group purchase (modules/team-seats/apple-seats.ts).
  svc("billing.apple-seats", "billing", "https://api.storekit.apple.com", "/groups/v1/transactions", ["GET", "POST", "DELETE"]),
  svc("billing.apple-seats-sandbox", "billing", "https://api.storekit-sandbox.apple.com", "/groups/v1/transactions", ["GET", "POST", "DELETE"]),
  svc("billing.apple-receipt", "billing", "https://buy.itunes.apple.com", "/verifyReceipt", ["POST"]),
  svc("billing.apple-receipt-sandbox", "billing", "https://sandbox.itunes.apple.com", "/verifyReceipt", ["POST"]),
  // Stripe SDK (packages/integrations stripe/billing.ts): only the resources that adapter uses
  // (sub-paths included). DELETE ends the subscription of a deleted account; checkout GET finds its open sessions, customers GET its customers.
  svc("billing.stripe.customers", "billing", "https://api.stripe.com", "/v1/customers", ["GET", "POST"]),
  svc("billing.stripe.subscriptions", "billing", "https://api.stripe.com", "/v1/subscriptions", ["GET", "POST", "DELETE"]),
  svc("billing.stripe.subscription-items", "billing", "https://api.stripe.com", "/v1/subscription_items", ["GET", "POST"]),
  svc("billing.stripe.invoices", "billing", "https://api.stripe.com", "/v1/invoices", ["GET"]),
  svc("billing.stripe.portal", "billing", "https://api.stripe.com", "/v1/billing_portal/sessions", ["POST"]),
  svc("billing.stripe.checkout", "billing", "https://api.stripe.com", "/v1/checkout/sessions", ["GET", "POST"]),
  svc("billing.google","billing", "https://androidpublisher.googleapis.com", "/androidpublisher/v3", ["GET", "POST"]),
]);

if (new Set(SERVICE_RULES.map(r => r.id)).size !== SERVICE_RULES.length ||
    SERVICE_RULES.some(r => RULES.some(e => e.id === r.id))) {
  throw new Error("Duplicate egress rule");
}

export function serviceEgressRules(): readonly ServiceEgressRule[] {
  return SERVICE_RULES;
}

/**
 * The canonical destination of a rule match, or undefined when the URL can
 * never match one: not https, a port, credentials, or a path that a provider
 * could normalize into a sibling.
 */
export function canonicalDestination(target: unknown): { origin: string; pathname: string } | undefined {
  const raw = typeof target === "string" ? target : target instanceof URL ? target.href : undefined;
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port !== "") return undefined;
  // A raw backslash, encoded separator, encoded dot or dot segment could be
  // normalized by the provider into a sibling path; refuse instead of guessing.
  // The Stripe client sends the raw path, not the one new URL() normalized.
  const rawPath = raw.replace(/^[a-z]+:\/\/[^/]*/i, "").split(/[?#]/)[0] ?? "";
  if (UNSAFE_PATH.test(rawPath) || UNSAFE_PATH.test(url.pathname) ||
      rawPath.split("/").some(s => s === "." || s === "..")) return undefined;
  return { origin: url.origin, pathname: url.pathname };
}

/** `prefix` itself or anything below it, on a segment boundary. "/" covers the whole origin. */
export function underPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

/** Origin + path-prefix + method match. Undefined means the request is denied. */
export function serviceEgressRuleFor(target: unknown, method: unknown): ServiceEgressRule | undefined {
  if (typeof method !== "string") return undefined;
  const to = canonicalDestination(target);
  if (!to) return undefined;
  const m = method.toUpperCase();
  return SERVICE_RULES.find(r => r.origin === to.origin && underPathPrefix(to.pathname, r.pathPrefix) &&
    (r.methods as readonly string[]).includes(m));
}

/** Message of every refusal caused by the rule source, whatever error class carries it. */
export const EGRESS_RULE_DENIED = "Destination denied by egress rules";

export function isEgressRuleDenial(err: unknown): boolean {
  return err instanceof Error && err.message === EGRESS_RULE_DENIED;
}

const beforeSend = new WeakSet<object>();

/** Marks a refusal thrown before its call sent anything, DNS included. */
export function deniedBeforeSend<E extends Error>(err: E): E {
  beforeSend.add(err);
  return err;
}

/**
 * True only for a marked refusal. The message is not enough: a redirect hop is
 * refused with the same one after the first request already left.
 */
export function isDeniedBeforeSend(err: unknown): boolean {
  return typeof err === "object" && err !== null && beforeSend.has(err);
}

/** `to`, the error a caller reports instead of `from`, keeps the mark when `from` carried it. */
export function carryDeniedBeforeSend<E extends Error>(from: unknown, to: E): E {
  return isDeniedBeforeSend(from) ? deniedBeforeSend(to) : to;
}

const NO_CONNECTION = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"];

/** The connection was never made, so nothing of the request arrived anywhere. */
export function noConnection(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && NO_CONNECTION.includes(code);
}

const afterSend = new WeakSet<object>();

/** Marks a failure of a later redirect hop: an earlier request of the same call has reached its server. */
export function failedAfterSend(err: unknown): unknown {
  if (typeof err === "object" && err !== null) afterSend.add(err);
  return err;
}

export function isFailedAfterSend(err: unknown): boolean {
  return typeof err === "object" && err !== null && afterSend.has(err);
}

/** EGRESS_RULES_ENFORCE, read per call so a runtime toggle applies at once. Default OFF. */
export function egressRulesEnforced(): boolean {
  return process.env.EGRESS_RULES_ENFORCE === "true";
}

/**
 * Whether an outbound request may leave under EGRESS_RULES_ENFORCE: an exact
 * rule (any purpose; egressFetch still checks the purpose) or a service rule.
 */
export function guardedDestinationAllowed(target: unknown, method: unknown): boolean {
  const m = typeof method === "string" ? method.toUpperCase() : undefined;
  if (!m) return false;
  const href = typeof target === "string" ? target : target instanceof URL ? target.href : undefined;
  if (href === undefined) return false;
  if (RULES.some(r => r.url === href && r.method === m)) return true;
  return serviceEgressRuleFor(target, m) !== undefined;
}
