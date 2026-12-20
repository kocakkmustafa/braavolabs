# Provider spend policy (MAL-01: BRA-111, BRA-214a, BRA-210)

Status: implemented behind `PROVIDER_SPEND_CAP` (OFF by default) except the
platform-key refusal, which is unconditional. Synthetic providers only in tests.
No live call, no spend, no provider-account change.

## Decision record

- **2026-12-20, founder (binding).** Braavolabs does not sell AI model or token
  usage. Customers use their own API keys, permitted subscriptions or local
  models. No paid model call on behalf of a customer may go through platform
  (Braavolabs-held) keys. Platform cap = 0 USD per month and per task, and
  **0 means OFF, never unlimited**; customers cannot change it. Enforcement:
  (A) our gateway rejects before sending, from a worst-case pre-call cost and a
  price table we maintain; (B) a provider-side budget on our keys as a second
  net. Customers may set optional company, project, agent and task budgets on
  their own API spend; reaching one stops the operation and the phone offers
  raise-limit or terminate. Reaching our budget stops with no approval path.
  Local models get no artificial token or task limits. Budget control must not
  require sending user content or API keys to our servers. Our infrastructure
  costs are outside this policy.
- The 12:30 MAL-01 session stopped because a platform-paid route needed a
  founder-chosen numeric cap, a provider-enforced gateway and authenticated
  terminal readback. The policy removes that need: the platform route is
  closed outright, and the metered route is the customer's own key, where a
  best-effort worst-case gate plus usage-metadata receipts is what the policy
  asks for.

## Routes (`route-policy.ts`)

| Route | Source | Enforcement |
|---|---|---|
| platform | `system`, `trial`, missing or unknown source | Refused before sending, always (`SpendBlocked("platform-off")`). `PLATFORM_SPEND_POLICY` is a frozen constant `0n`; `capAllows(0n, …)` is false for every amount. No env, row or body changes it. |
| tenant-key | `byok-default` / `byok-fallback` on a cloud provider | Metered: worst-case hold, single send, settled-only receipt. Customer budgets enforced when set. |
| local | `byok-*` on OLLAMA / LMSTUDIO / CUSTOM | Exempt: no token, task or spend limit, no hold. A CUSTOM endpoint is the tenant's own; its price is unknown to us and never invented. |
| subscription | `subscription` (not produced by the chain yet; MAL-10) | Not metered as API spend. Refused on the governed server path until MAL-10 defines it. |

## Worst-case pre-call price

`worstCaseMicros(model, bound)`:
- Price comes from `MODEL_PRICES` by **exact entry, or an Anthropic dated
  snapshot (`claude-…-YYYYMMDD`) of an exact entry**. Other vendors' dated ids
  can carry a different price (`gpt-4o-2024-05-13` is not `gpt-4o`), and the
  display table's family-prefix fallback is not used (a prefix can map `o1-pro`
  onto `o1`). Anything else is unknown (`null`), never zero.
- Worst case = 2x the list price (`WORST_CASE_FACTOR`, covering cache-write
  1.25x and long-context 2x/1.5x premiums), with explicit tier overrides where
  2x is not enough (Haiku 5.5 above 100K prompt tokens).
- Input tokens are bounded by UTF-8 bytes of system prompt, messages and tool
  schemas (byte-level tokenizers emit at most one token per byte) plus 64 per
  message and 1024 fixed framing tokens. Output is bounded by the request's
  max tokens, which includes reasoning tokens.
- `bound` (sizes only) is part of the request binding, so a changed size is a
  changed request.

Maintaining the table is our job: a new model is unpriced until an exact entry
is added. Unpriced on the customer's own key is allowed only when no customer
budget applies (cost recorded as `model.cost.unknown`), and stops
(`price-unknown`) when one does.

## Production authority (`lib/provider-authority.ts`)

`tenantKeyProviderAuthority()` implements `ProviderAuthority` and is wired into
every governed loop (sequential executor, hierarchical manager and worker)
when `PROVIDER_SPEND_CAP=true`.

- `approved`: tenant-key route only; valid bound; priced; step RUNNING under
  an ACTIVE company; the tenant's own credential row for the provider exists
  (presence only, key material never selected). Returns the worst case as the
  hold maximum, `keySource = payer = tenant`, a 120 s permit, and an outside
  ledger that counts spend recorded outside holds (legacy run/step cost, paid
  tools) with the same filters the spend store's coverage check uses, so
  earlier spend is never treated as free. Project budget is read from
  `Pipeline.config.monthlyBudgetUsd` with the company-budget validator.
- **Single send.** With `PROVIDER_SPEND_CAP=true`, `chatCompletion` refuses
  every cloud request that does not carry a single-use token from
  `lib/single-send.ts`. The governed dialer and the unpriced path mint one token
  per request; the token is consumed on first use and switches off every
  transport retry (Anthropic SDK `maxRetries: 0`, our OpenAI-compatible loop to
  one attempt, no `withRetry`). One approved call is one wire request. The
  tenant's own local endpoints (OLLAMA / LMSTUDIO / CUSTOM) pass without a token.
- `sendBounded`: our gateway. Refuses an expired permit, an unapproved call, a
  changed binding or model, a non-tenant route, or a second send of the same
  callId, before the dialer runs. The durable once-only guarantee across
  processes is the `spend_holds (tenant_id, call_id)` primary key and the
  open-hold check right before sending (existing #714 model).
- `receipt`: settled-only, from the usage the customer's provider reported in
  the response, priced at the list price or a listed higher tier above its
  prompt threshold (Haiku 5.5 above 100K). A call approved but never handed to
  the wire is a proven no-charge: the transport marks the single-send token
  immediately before the network request, so any failure before that mark
  (pre-flight tool refusal, reasoning-effort check, key resolution) cancels the
  hold and closes the key. A definite 4xx refusal (408 excluded) counts as no
  charge, the same rule the paid-tool path uses; 5xx, 408, timeouts and lost
  responses keep the hold open. Missing, incomplete or lost usage
  returns `null`: the hold stays open at its worst case (conservative for the
  customer's budget) and nothing is settled as zero. An actual above the hold
  halts the tenant fence (existing overrun path).

The reservation itself (#714 `reserve` / `resolveHold`, #731 receipt snapshot)
is unchanged: scopes tenant, company, project, agent, run, job; a null limit is
"not set"; open holds survive month rollover; settled rows are immutable.

## Metadata-only contract (`budget-contract.ts`)

For an executor on the customer's machine (CLI, desktop) that holds the key
itself. `BudgetQuery` (route, provider, model, worst case or null, scope ids)
and `UsageReport` (token counts, cost or null) are strict schemas: a
`messages`, `prompt` or `apiKey` field is rejected. `decideBudget` returns
`allow` or `stop`; a stop carries `approval: "none"` for the platform route and
`"raise-or-terminate"` for a customer budget, which MAL-04 / AJS-03 turn into
the phone approval. `MetadataLedger` accepts a callId once, treats an identical
redelivery as a duplicate and a different one as a conflict, and keeps an
unknown cost as unknown.

## Provider-side budget (enforcement B)

Not code. A spending limit on each platform provider account is a provider
account setting for the founder or release owner. Because the platform route
is closed in code, B is a second net only.

## Remaining gaps (recorded, not done here)

1. **Tenant-less fallback in `runAgentLoop`** (no tenantId, no override) still
   dials the system Anthropic key. No production customer path reaches it
   (executor, hierarchical runner, multi-model, research and cascade all pass a
   tenant or a tenant link override; bench `/run` is operator-only), but about
   twenty loop tests use it. Closing it needs those tests moved to an override.
2. **Web research search APIs** (Tavily / Serper / Brave) run on platform env
   keys for tenant research sessions. They are not model calls; whether they
   fall under the policy is a founder question.
3. **Run budget default**: the executor passes `Run.budgetUsd ?? 1` as the loop
   allowance, a pre-existing per-step limit even when the customer set no task
   budget. Policy-wise this should become "no limit when unset"; changing it
   touches executor semantics beyond this item.
4. **Agent budget storage**: no column or config holds an agent budget, so the
   agent scope limit is always null. Needs a schema field (shared schema owner).
5. **Media and voice** (`media.service.ts`) use the tenant's own keys (no
   platform key) but are not metered against customer budgets; with
   `PROVIDER_SPEND_CAP=true` they stay refused (409).
6. **Server persistence for client-side reports**: `MetadataLedger` is the
   executor-side reference; a server route storing `UsageReport`s per callId
   needs a table (schema request) and the MAL-04 phone flow.
7. **Ambiguous failures keep the hold open.** A timeout, 5xx or lost
   response after the request left may have been charged; the hold stays open
   at its worst case and counts against customer budgets until a later
   readback (no provider readback API is used for tenant keys). A provider
   usage-readback job is future work.
8. **Flag-on regressions (all fail closed):** a governed error does not fail
   over to the next link or downgrade to prompt tools; a step mixing priced and
   unpriced/local turns breaks the settled-prefix check on resume; CASCADE and
   compare legs reuse turn-0 call ids in one step; RUN_LOOP_BUDGET counts only
   priced turns; image content would break the byte bound (text only today);
   Gemini thinking tokens are outside `candidatesTokenCount` (an overrun then
   halts the tenant fence). The run/step `costUsd` of an unpriced call still
   holds the loop's fail-expensive estimate, while its activity record says
   unknown. Deepseek-reasoner output may exceed max tokens (same overrun halt).
9. **Model identity after send**: the #714 check refuses a result whose
   `model` differs from the requested id. If a provider answers an alias with a
   dated id, the call fails after sending and its hold stays open. Needs an
   alias-aware comparison (unchanged here to keep the #714 contract).
10. **Scale threshold**: the outside ledger reads at most 5,000 runs created
    this month per tenant; above that the tenant-key call fails closed.
11. **Override paths** (`aiConfigOverride` takeover, cascade, multi-model
   candidates) carry no chain source; under the cap they fail closed as
   platform. They need the link's source threaded through to be metered.
