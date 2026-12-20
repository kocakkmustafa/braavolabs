# Guarded egress rules (BRA-504 / ONY-09)

`egress-rules.ts` is the only source of external access rules for guarded
execution. Rules are server-owned code; nothing a tenant, connector publisher,
installation, manifest, model or tool argument supplies can add, widen or alias
one. A request matches a rule only by exact canonical URL, method and purpose.

## Execution paths bound to the rules

With `MCP_RUN_AUTHORITY=true` (default OFF), or for a call carrying a run pin:

| Path | Binding |
|---|---|
| MCP `tools/call` (`callTool`) | Always `egressFetch("mcp")`. No rule, no socket. |
| MCP request with an auth header or query string (`listTools` discovery, refresh) | `egressFetch("mcp")`. Credential-bearing traffic leaves only to a rule. |
| Pinned dispatch (`executeMcpTool`) | After `recheckRunTool`, the installed endpoint must match a rule before credentials are decrypted, the provider subject is verified or anything is sent. The endpoint is part of the source revision the pin was issued for, so the rule is a fixed function of the authorization. |
| GitHub subject check (`github-subject.ts`) | `egressFetch("identity")` and `egressFetch("probe")`. |

`egressFetch` re-evaluates the destination with the `@braavo/core` sandbox
policy built from the rule, resolves DNS afresh on every call, rejects any
unsafe answer, pins the socket to the validated address on a fresh socket and
never follows a redirect.

Side effect, intended: in authority mode no credential-bearing connector other
than a rule destination can be discovered, installed with a live probe or
refreshed. Cleartext `http://` with credentials keeps the "HTTPS is required"
refusal before DNS.

## Outside the rule source (unchanged, recorded)

- MCP discovery without an auth header or query string: SSRF guard only (fresh
  validation, same-origin redirects). The rule source does not cover a secret
  placed in the URL path by a connector publisher; such a URL is treated as
  credential-free.
- Legacy mode with `MCP_RUN_AUTHORITY` off: SSRF guard only.
- OAuth token refresh and upstream revoke (`oauth-refresh.ts`,
  `connector-lifecycle.ts`): SSRF guard and same-site check. OAuth2 installs
  cannot be pinned.
- Other outbound clients (LLM providers, research, SSO, voice, external
  adapters) and OS-level egress of the host.

## Provider coverage is separate

Every rule has `providerProof: "none"`. A rule states where a guarded call may
go, never that the provider behind it was verified. Real provider proof (live
GitHub identity and MCP behaviour, trusted provisioning of the provider
account) is a separate gate recorded with a date outside this code. Tests use
mocked DNS and sockets only.
