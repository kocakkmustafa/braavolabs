# Guarded egress rules (BRA-504 / ONY-09)

`egress-rules.ts` is the only source of server-owned external access rules.
Destinations a tenant's owner approved are a second, separate source, see
"Approved by the tenant's owner". Server rules are code; nothing a tenant, connector publisher,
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

## Other outbound clients (EGRESS_RULES_ENFORCE, default OFF)

The rule source also holds service rules: a fixed provider origin, a path
prefix matched on a segment boundary and a method set, for the LLM providers,
research search APIs, memory embeddings, platform GitHub, Google and Apple
sign-in (Google token exchange and signing certificates; Apple keys, token and
revocation), the Slack app, voice, media and paid tools,
push, email and store billing. `guardedDestinationAllowed` accepts an exact
rule (above) or a service rule and nothing else. Encoded or backslash path
separators and dot segments, non-default ports, credentials and non-HTTPS
schemes never match (`:443` is the default port and is normalized away).

With `EGRESS_RULES_ENFORCE=true` (read per call, so a toggle applies at once):

| Transport | Binding |
|---|---|
| Global `fetch` (research search, GitHub and Apple sign-in incl. `jose` remote JWKS, Apple revocation, Slack, embeddings, voice, media, paid tools, push, email, store billing, Gemini, fetch-based `packages/integrations` adapters) | `installEgressGuard()` runs first in `index.ts` and `worker.ts`. The request is built as fetch would build it, its URL and method are checked, a rule match is sent with `redirect: "error"`. Without a rule, a live `integration` approval of the calling tenant sends the request through `safeExternalFetch` (validated and pinned address, no redirect); otherwise it is refused before any socket. |
| `safeExternalFetch` (credential-free MCP discovery, OAuth token refresh, upstream revoke, SSO, external adapters, custom voice, research page reads, OpenAI-compatible clients, provider model listing) | The entry URL and every redirect hop must match a rule, or an approval of the calling tenant for the purpose the caller names (`tenantEgress`). Checked before DNS and again right before the socket. Https and a public address are then mandatory, whatever the caller allows otherwise. A request with `requireLocalDestination` (local models) is local, not external, and is not bound. |
| Anthropic SDK (`services/ai-client.ts`) | The SDK keeps its own HTTP stack. `EgressBoundAnthropic.prepareRequest`, the hook the SDK runs before every attempt with the final URL, calls `bindSdkRequest`: no rule, no socket and no SDK retry; a rule match is sent with `redirect: "error"`. `ANTHROPIC_BASE_URL` cannot move the call off the rules. |
| `google-auth-library` (Google sign-in, Play billing token, Pub/Sub push verification) | Every client is built through `bindGoogleAuthClient`, a request interceptor that calls `bindSdkRequest` once per request, before the first send and outside the library's retries. |
| Stripe SDK (`packages/integrations`, `stripe/billing.ts`) | The SDK's default Node client is kept; its `makeRequest` checks the final URL before every attempt. Rules exist only for the resources that adapter uses (customers, subscriptions, subscription items, portal and checkout sessions), sub-paths included; `DELETE` is allowed for subscriptions only, to end the one of a deleted account; some of its exported functions have no API caller today. That client never follows a redirect. Idempotency keys and SDK retries are unchanged, so a refused call is refused again on each SDK retry, always without a socket. It surfaces as a `StripeConnectionError` with the reason in `detail`; reads of a customer or subscription throw it instead of answering "not found", and the subscription view answers 503 `STRIPE_EGRESS_DENIED`. |
| HubSpot SDK (`packages/integrations`, `hubspot/client.ts`) | A request middleware checks the final URL before the request, and any redirect hop is refused before its socket. `api.hubapi.com` has no rule, like every other tenant integration, so with the flag on HubSpot sync needs an `integration` approval. The SDK keeps its own stack: the host is fixed by code, but the socket is not pinned to a validated address. |
| Local `claude` program (`LLM_PROVIDER=local`; `modules/agent/claude-local.ts`, `modules/company/builder.ts`) | A child process opens its own connections, so it is refused before it starts (`assertLocalClaudeAllowed`). |

A new client of any of these libraries must be built the same way.
`packages/integrations` cannot import the API, so `installEgressGuard()` publishes
the check under the global symbols `braavo.egressGuard.check` (Stripe) and
`braavo.egressGuard.tenantCheck` (HubSpot, also accepts an approval); a process with the
flag on that did not install it refuses every Stripe and HubSpot request.

With the flag off every transport behaves exactly as before.

Fail closed when ON: every tenant-chosen destination
(custom OpenAI-compatible base URLs, SSO issuers, external adapter base URLs,
connector OAuth token and revoke endpoints, credential-free MCP discovery,
research page reads, custom voice endpoints, skill publishing from a GitHub
codeload URL) and every fetch-based `packages/integrations` adapter host (Airtable,
Notion, Google Workspace, social, Discord, Trello, Calendly, Intercom and the
tenant-hosted Shopify, WordPress, Zendesk, WhatsApp) is refused until that
tenant's owner approves it, because no server-owned rule names it. (One shared exception: the Google adapters' token
refresh uses the same `oauth2.googleapis.com/token` as sign-in and is allowed;
their data APIs need an approval.) Research page reads and the codeload URL
outside a tenant's request stay refused. An approval covers GET and POST only: the PUT, PATCH
and DELETE calls of the Shopify, Sheets, Zendesk, Trello, Notion and Airtable adapters stay refused
(nothing in the API uses them today).

## Approved by the tenant's owner

`tenant-egress-rules.ts` reads the table `tenant_egress_rules`; the only writer is
`/api/v1/egress-rules` (`modules/settings/egress-rules-router.ts`), used by the
card in Settings > Governance. One row is one https origin, a path prefix, GET
and/or POST, and a purpose: `llm`, `sso`, `external`, `connector`, `voice` or
`integration`.

- Only an OWNER approves (route, transaction and table trigger); an ADMIN lists
  and removes. Editing a setting never approves its destination. Every approval
  and removal writes an `activity_log` row in the same transaction.
- The tenant is the caller's verified id, the bound tenant or the tenant of the
  running tool call. None, or two that differ, means refused.
- Every request and redirect hop reads the live rows. There is no cache, so a
  removal counts for the next request in every process. A failed read refuses.
- An approval never opens http, a port, an IP literal, a private or loopback
  address or an encoded path, and never replaces the exact rules of authority
  mode (`MCP_RUN_AUTHORITY`).
- At most 200 live approvals per tenant.

`EGRESS_RULES_APPROVAL=true` opens the route before enforcement (OFF: 404), so
owners can approve while nothing is refused yet. Enforcement alone opens it too.
Order: approval on, owners approve, enforcement on.

Choices that are open, with the safe default that is built:

| Question | Built default |
|---|---|
| Destinations configured before enforcement | Not approved automatically. The route lists them as `pending` and the owner approves each. Encrypted ones (custom voice endpoint, connector token and revoke endpoints, webhook targets) are not decrypted for the list; the owner enters them. A sign-in provider's token and key addresses appear after its first discovery. |
| Research page reads | Stay refused while enforcement is on: the addresses come from search results, so no list can name them. |
| Private hosts (own n8n, own model server) | Cannot be approved. Only the local model path (`requireLocalDestination`) reaches a local address. |

`ENV/compose.prod.yaml` passes the flag to the API and the worker, default
`false`. `ENV/compose.yaml` holds only Postgres and Redis, so it has no service
to pass it to.

## Governed spend holds

A governed LLM call opens a spend hold at its worst-case amount. A refusal
releases the hold only when it was thrown before anything was sent
(`isDeniedBeforeSend`: the guarded `fetch`, the Anthropic hook, the checks of
`safeExternalFetch` before its first socket). A governed call is one request without retries,
so nothing left. Every other failure keeps the hold: a redirect hop refused after
the first request left (same message, not marked), a socket error, a timeout, a 5xx.
Paid tools (media, voice) follow the same mark: such a refusal corrects the
recorded estimate to zero, a refused media generation is stored with cost zero
and a refused outbound call gives its hourly slot back. Every other failure
keeps the estimate (`modules/spend-cap/spend-policy.md`). A run cancelled at the
same moment keeps it too.
With `RUN_TASK_EFFECTS` on, a tool call refused before sending also gives its
"already requested" mark back. When an earlier request of the same call had left,
neither the mark nor the estimate is given back; a token refresh only prepares the
action and does not count. An approved call that was not sent is recorded as `NOT_RUN`.

## Outside the rule source (recorded)

- Legacy MCP mode with `MCP_RUN_AUTHORITY` off and `EGRESS_RULES_ENFORCE` off:
  SSRF guard only. A secret placed in a URL path by a connector publisher is
  still treated as credential-free.
- Observability exporters (Sentry, OpenTelemetry) and OS-level egress of the
  host.

## Provider coverage is separate

Every rule, exact or service, has `providerProof: "none"`. A rule states where a guarded call may
go, never that the provider behind it was verified. Real provider proof (live
GitHub identity and MCP behaviour, trusted provisioning of the provider
account) is a separate gate recorded with a date outside this code. Tests use
mocked DNS and sockets only.
