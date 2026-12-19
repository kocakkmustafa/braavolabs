import { evaluateSandboxAccess } from "@braavo/core";
import { safeExternalFetch, SsrfError } from "./ssrf";

// Server-owned pairs only. A connector registration, audience or tool argument
// cannot grant an origin, a sibling path or even a normalized URL alias.
export const githubMcpEndpoint = "https://api.githubcopilot.com/mcp/";
export const githubIdentityEndpoint = "https://api.github.com/user";

export async function githubProviderFetch(
  purpose: "identity" | "probe" | "mcp",
  target: string,
  init: RequestInit,
): Promise<Response> {
  const identity = purpose === "identity";
  const expected = identity ? githubIdentityEndpoint : githubMcpEndpoint;
  if (target !== expected || (init.method ?? "GET") !== (identity ? "GET" : "POST")) {
    throw new SsrfError("Provider destination denied");
  }
  const url = new URL(target);
  const decision = evaluateSandboxAccess({
    // Network-only adapter. No file operation is exposed.
    workspaceRoot: "/srv/work",
    allowWrite: false,
    shell: false,
    networkAllowlist: [{ host: identity ? "api.github.com" : "api.githubcopilot.com", port: 443 }],
  }, { kind: "net.connect", host: url.hostname, port: Number(url.port || 443) });
  if (decision.decision !== "allow" || !decision.needsResolvedIpCheck) {
    throw new SsrfError("Provider destination denied");
  }
  // Resolve afresh on every call, reject any unsafe answer and use only the
  // validated address in the socket lookup. Never replay on a redirect.
  return safeExternalFetch(target, init, {
    requireHttps: true, maxRedirects: 0, freshSocket: true,
    ...(purpose === "mcp" ? {} : { maxResponseBytes: 65536 }),
  });
}
