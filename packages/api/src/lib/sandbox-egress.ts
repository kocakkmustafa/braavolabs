import { evaluateSandboxAccess } from "@braavo/core";
import { type EgressPurpose, egressRuleById, egressRuleFor } from "./egress-rules";
import { safeExternalFetch, SsrfError } from "./ssrf";

// Server-owned rules only (egress-rules.ts). A connector registration, audience
// or tool argument cannot grant an origin, a sibling path or a normalized alias.
export const githubMcpEndpoint = egressRuleById("github.mcp").url;
export const githubIdentityEndpoint = egressRuleById("github.identity").url;

/** Every guarded outbound request goes through here. Returns only on a rule match. */
export async function egressFetch(
  purpose: EgressPurpose,
  target: string,
  init: RequestInit,
): Promise<Response> {
  const rule = egressRuleFor(purpose, target, init.method ?? "GET");
  if (!rule) throw new SsrfError("Provider destination denied");
  const url = new URL(rule.url);
  const decision = evaluateSandboxAccess({
    // Network-only adapter. No file operation is exposed.
    workspaceRoot: "/srv/work",
    allowWrite: false,
    shell: false,
    networkAllowlist: [{ host: rule.host, port: rule.port }],
  }, { kind: "net.connect", host: url.hostname, port: Number(url.port || 443) });
  if (decision.decision !== "allow" || !decision.needsResolvedIpCheck) {
    throw new SsrfError("Provider destination denied");
  }
  // Resolve afresh on every call, reject any unsafe answer and use only the
  // validated address in the socket lookup. Never replay on a redirect.
  return safeExternalFetch(rule.url, init, {
    requireHttps: true, maxRedirects: 0, freshSocket: true,
    ...(purpose === "mcp" ? {} : { maxResponseBytes: 65536 }),
  });
}

/** Kept for existing callers; identical to egressFetch. */
export const githubProviderFetch = egressFetch;
