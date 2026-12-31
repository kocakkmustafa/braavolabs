// BRA-504 / ONY-09. Binds the process-wide fetch to the egress rule source.
//
// Most outbound clients (research search APIs, GitHub SSO, voice, media, paid
// tools, push, email, store billing, the Gemini client) call the global fetch.
// installEgressGuard wraps it once at process start. With EGRESS_RULES_ENFORCE
// off (default) the wrapper passes every call through unchanged. With it on,
// a request leaves only if its URL and method match a rule in egress-rules.ts or
// a destination the calling tenant's owner approved for its integrations
// (tenant-egress-rules.ts); anything else, including a non-HTTPS scheme or an unparseable URL, is refused
// before a socket opens, and redirects are refused so a rule destination cannot
// bounce the request elsewhere. safeExternalFetch (lib/ssrf.ts) applies the same
// check on its own transport. Clients with their own HTTP stack (Anthropic SDK,
// google-auth-library) keep that stack and call bindSdkRequest from the hook the
// client runs before each request; the Stripe and HubSpot SDKs reach the same
// check through a global symbol: see egress-rules.md.

import { noteRequestLeft } from "./tool-call-context";
import type { OAuth2Client } from "google-auth-library";
import { deniedBeforeSend, EGRESS_RULE_DENIED, egressRulesEnforced, guardedDestinationAllowed, isDeniedBeforeSend } from "./egress-rules";
import { safeExternalFetch } from "./ssrf";

/** Always thrown before the refused request is handed to its transport. */
export class EgressDeniedError extends Error {
  constructor() {
    super(EGRESS_RULE_DENIED);
    this.name = "EgressDeniedError";
    deniedBeforeSend(this);
  }
}

/** Read by packages/integrations/src/lib/egress.ts, which cannot import this package. */
const CHECK = Symbol.for("braavo.egressGuard.check");

/** Same, for an SDK of a tenant's own integration: also accepts that tenant's approval. */
const TENANT_CHECK = Symbol.for("braavo.egressGuard.tenantCheck");

const ORIGINAL = Symbol.for("braavo.egressGuard.original");

type FetchFn = typeof globalThis.fetch;

function requestTarget(input: unknown): { url: unknown; method: unknown } {
  if (typeof Request !== "undefined" && input instanceof Request) {
    return { url: input.url, method: input.method };
  }
  if (input instanceof URL) return { url: input.href, method: undefined };
  return { url: typeof input === "string" ? input : undefined, method: undefined };
}

/** Throws EgressDeniedError when enforcement is on and the request has no rule. */
export function assertEgressAllowed(input: unknown, init?: RequestInit): void {
  if (!egressRulesEnforced()) return;
  const { url, method } = requestTarget(input);
  if (!guardedDestinationAllowed(url, init?.method ?? method ?? "GET")) throw new EgressDeniedError();
  noteRequestLeft();
}

/** assertEgressAllowed, or a live "integration" approval of the calling tenant. */
async function assertIntegrationAllowed(url: string, method: string): Promise<void> {
  if (!egressRulesEnforced() || guardedDestinationAllowed(url, method)) return noteRequestLeft();
  const { tenantDestinationAllowed } = await import("./tenant-egress-rules");
  if (!await tenantDestinationAllowed({ purpose: "integration" }, url, method)) throw new EgressDeniedError();
  noteRequestLeft();
}

/**
 * A request of the global fetch without a server-owned rule. The integration
 * adapters send this way, so a live "integration" approval of the calling
 * tenant lets it out, but only through safeExternalFetch: public address,
 * pinned socket, no redirect.
 */
async function sendApproved(request: Request, signal: RequestInit["signal"]): Promise<Response> {
  const { tenantDestinationAllowed } = await import("./tenant-egress-rules");
  if (!await tenantDestinationAllowed({ purpose: "integration" }, request.url, request.method)) {
    throw new EgressDeniedError();
  }
  const body = request.body === null ? undefined : new Uint8Array(await request.arrayBuffer());
  // The global fetch adds these two while it sends; the pinned transport does not, and GitHub refuses a request without a User-Agent.
  const headers = new Headers(request.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", "node");
  if (!headers.has("accept")) headers.set("accept", "*/*");
  try {
    return await safeExternalFetch(request.url, {
      method: request.method, headers, signal, ...(body ? { body } : {}),
    }, { requireHttps: true, maxRedirects: 0, tenantEgress: { purpose: "integration" } });
  } catch (err) {
    if (isDeniedBeforeSend(err)) throw new EgressDeniedError();
    throw err;
  }
}

/**
 * For a client that sends through its own HTTP stack. Call it from the hook that
 * sees the final URL and request options. OFF: nothing changes. ON: throws
 * without a rule match, otherwise forbids redirects on the options that are sent.
 */
export function bindSdkRequest(url: string | URL, options: { method?: string; redirect?: RequestInit["redirect"] }): void {
  if (!egressRulesEnforced()) return;
  assertEgressAllowed(url, { method: options.method });
  options.redirect = "error";
}

/** Binds a google-auth-library client. The hook runs once per request, before its first send and outside its retries. */
export function bindGoogleAuthClient<T extends OAuth2Client>(client: T): T {
  client.transporter.interceptors.request.add({
    resolved: async config => {
      bindSdkRequest(config.url, config);
      return config;
    },
  });
  return client;
}

/**
 * A child process opens its own connections, which no in-process check sees.
 * Called before each start of the local `claude` program (LLM_PROVIDER=local).
 */
export function assertLocalClaudeAllowed(): void {
  if (!egressRulesEnforced()) return;
  throw new Error("LLM_PROVIDER=local is refused while EGRESS_RULES_ENFORCE is on: the local claude program " +
    "opens its own connections, which the egress rules cannot check. Use LLM_PROVIDER=api.");
}

/** Wraps a fetch implementation with the rule check. Exported for tests. */
export function guardFetch(original: FetchFn): FetchFn {
  const existing = (original as unknown as Record<symbol, unknown>)[ORIGINAL];
  if (existing) return original;
  const guarded = function (this: unknown, input: Parameters<FetchFn>[0], init?: RequestInit) {
    if (!egressRulesEnforced()) return original.call(this, input, init);
    // Build the request exactly as fetch would, so the URL and method that are
    // checked are the ones sent, whatever shape input and init have.
    let request: Request;
    try {
      request = new Request(input, init);
    } catch (err) {
      return Promise.reject(err);
    }
    // The caller's own signal goes along: the one of `request` only follows it while `request` is in memory, and an answer is
    // still being read after that. It decides nothing about the destination.
    const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
    if (!guardedDestinationAllowed(request.url, request.method)) {
      return sendApproved(request, signal);
    }
    noteRequestLeft();
    return original.call(this, new Request(request, { redirect: "error" }), { signal });
  } as FetchFn;
  Object.defineProperty(guarded, ORIGINAL, { value: original });
  return guarded;
}

/** Idempotent. Called once at the top of each process entry point. */
export function installEgressGuard(): void {
  Object.defineProperty(globalThis, CHECK, {
    value: (url: string, method: string) => assertEgressAllowed(url, { method }),
    configurable: true,
  });
  Object.defineProperty(globalThis, TENANT_CHECK, { value: assertIntegrationAllowed, configurable: true });
  if (typeof globalThis.fetch !== "function") return;
  globalThis.fetch = guardFetch(globalThis.fetch);
}

export function egressGuardInstalled(): boolean {
  return typeof globalThis.fetch === "function" &&
    Boolean((globalThis.fetch as unknown as Record<symbol, unknown>)[ORIGINAL]);
}
