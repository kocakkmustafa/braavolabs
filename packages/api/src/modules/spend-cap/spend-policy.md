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
| member-key | `member-key` (only from `services/member-key-route.ts`) on a cloud provider | Metered like tenant-key, hold `key_source`/`payer` = `member`. See "Member keys". |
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
  2x is not enough (Haiku 5.5 above 100K prompt tokens). Where a cache write
  meets the long-prompt rate (GPT-6 above 272K: 2.5x input), the bound uses the
  listed write rate, so no reported usage settles above the hold.
- Input tokens are bounded by UTF-8 bytes of system prompt, messages and tool
  schemas (byte-level tokenizers emit at most one token per byte) plus 64 per
  message and 1024 fixed framing tokens. Output is bounded by the request's
  max tokens, which includes reasoning tokens.
- `bound` (sizes only) is part of the request binding, so a changed size is a
  changed request.

### The written and the read part of a prompt

`settledMicros(model, input, output, cache?)` prices the part of the prompt a
provider wrote to its cache (`cacheWriteTokens`) and the part it read from it
(`cacheReadTokens`). Both lie inside `input` and do not overlap; more than
`input` is no valid usage. `CACHE_RATES` lists a rate only where the provider's
page is clear. A part without a listed rate, or that nobody reported, costs the
input price. A long prompt's rates apply to the whole call, and both parts count
towards its threshold. The prompt is one sum, rounded up once.

| Provider | Counted (pages read 2026-12-26) |
|---|---|
| OpenAI GPT-6 (also through OpenRouter) | write 1.25x, read 0.1x, both doubled above 272,000 input tokens; `usage.prompt_tokens_details.cache_write_tokens`, `.cached_tokens` (developers.openai.com: pricing, prompt caching, chat completions reference; openrouter.ai: prompt caching). A cache point is set by default, for 30 minutes. The 12-hour write (2.5x) exists only in the Responses API, which is not used here |
| DeepSeek | read at the peak-hour hit price; `prompt_cache_hit_tokens`, only when hit and miss add up to `prompt_tokens` (api-docs.deepseek.com: pricing, KV cache) |
| Mistral Large 4 | read 0.1x; `cached_tokens` (docs.mistral.ai: pricing, prompt caching). No read price is listed for Small 4 |
| Anthropic | nothing: a cache is used only when a request marks it, and no request here does. A request that starts to must also count `cache_creation_input_tokens` and `cache_read_input_tokens`, which lie outside `input_tokens` |
| Google | input price: the page does not say whether `cachedContentTokenCount` lies inside `promptTokenCount`. From 2027-01-12 a write on Gemini 4 costs 1.25x, inside the hold |
| Groq | input price: reads are half price for `openai/gpt-oss-*`, but the same names exist at OpenRouter |
| Cerebras | input price, which is what a read costs |
| Kimi, Qwen, Zhipu, other OpenRouter models | input price: no clear page or no per-model rate read |

Only a write can cost more than the input price, so an uncounted read is never
too low. A provider answer whose counts contradict each other counts as a prompt
written whole, the dearest case for the prompt it reported.

Maintaining the table is our job: a new model is unpriced until an exact entry
is added. Unpriced on the customer's own key is allowed only when no customer
budget applies (cost recorded as `model.cost.unknown`), and stops
(`price-unknown`) when one does. A send that failed but may have been charged
(no answer in time, a 5xx) is recorded the same way with `answered: false`, on
the company's key and on a member's. A definite refusal is not: it costs nothing.
On the company's key the step goes on after it (`stepContinues`), so the row does
not stop a step from being resumed before its first answer. A budget set later in
the same month counts it as it counts every call of unknown price: the run cannot
be measured, so the budget admits nothing until the next month (`model_cost_unknown`).

## Production authority (`lib/provider-authority.ts`)

`tenantKeyProviderAuthority()` implements `ProviderAuthority` and is wired into
every governed loop (sequential executor, hierarchical manager and worker)
when `PROVIDER_SPEND_CAP=true`.

- `approved`: tenant-key route only; valid bound; priced; step RUNNING under
  an ACTIVE company; the tenant's own credential row for the provider exists
  (presence only, key material never selected). Returns the worst case as the
  hold maximum, `keySource = payer = tenant`, a 120 s permit, and an outside
  ledger that counts spend recorded outside holds (legacy run/step cost, paid
  tools), each run and step compared with its own settled holds
  (`lib/uncovered-cost.ts`), so earlier spend is never treated as free. Project budget is read from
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
"not set"; open holds survive month rollover; settled rows are immutable. When
the month turns between the fence and the hold, the transaction rolls back and is
decided once more against the limits of the new month; nothing was sent and the
hold exists once.

## Local model at a limit (MAL-05, `local-fallback.ts`)

`SPEND_CAP_LOCAL_FALLBACK` (OFF by default, only together with `PROVIDER_SPEND_CAP`). When a limit the customer set does not
cover the next model call of a governed step, the same turn, with the same messages, goes to the next link of the customer's own
chain that runs on their own machine.

- **Which refusals.** `SpendBlocked.limit` is set for the six limits of the ledger, for the run's own USD limit (`run`) and for
  the allowance the step was given (`step`). Every other refusal stays a refusal: unknown price, halted account, platform key,
  loop ceiling, and the default allowance of a loop nobody gave a budget.
- **Which model.** `runsOnOwnMachine` (`services/provider-chain.ts`): OLLAMA or LMSTUDIO, not a model that Ollama runs in its
  cloud, not a known paid address. The model checked is the one that would be sent. A CUSTOM endpoint never takes over: it may be
  a paid service. Cloud links in between are passed over, and the loop asks none of them afterwards.
- **When none answers** (or the team's rules leave it out) the step ends with the refusal of the limit, as without the switch, so
  the offer to raise it stays. No handoff is opened.
- **Shown.** `run.provider_failover` with `cause: "spend_limit"` is written before the local model is asked; if it cannot be
  written, the switch does not happen. Then the run event `PROVIDER_FAILOVER` with the same cause, a sentence in the note of the
  step, and a line in the activity of the run. A failed local model leaves `run.local_fallback_failed` and is named in that note:
  each sentence stands there once, the one that was true last at the end. A delegation keeps these sentences when it is paused and
  when it goes on, also under a higher limit. While a Stop holds it, its note is the reason of the Stop alone, because the clients
  read the code from that whole text; the sentences come back when it goes on. One that nobody takes up again says only that. The
  activity of the run has the switch at all times.
- **Taken up again.** A step that waited starts with the first link again, so a raised limit brings the paid model back. A turn the
  local model answered has no settled hold; it counts as a turn without the cap. When an earlier hold for that turn was given back
  (a pause right before the send), `model.turn.local` with that turn, counted from the start of the step, is written before the
  local model is asked, and it is what lets the step go on. This holds for every local turn under `PROVIDER_SPEND_CAP`, also
  without this switch: the paid provider was passed over for its failures, or the customer put the local model first.
- **Never the other way.** A local default has no cloud link in its chain (SEC-BRA-04); nothing here changes that.
- **Not covered.** Runs on a member's own key (one link, no chain), a handoff to a named provider, and research, compare and chat,
  which have no step that could show the switch: they are refused as before. A run whose own budget is used up before a step
  begins, or that is not admitted at its start, ends there as before.
- **Known edges.** With `RUN_LOOP_BUDGET` on, calls of a local model are not counted as turns (nor were they before). An OLLAMA or
  LMSTUDIO link the customer pointed at a paid address that is not in the list counts as their own machine.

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

## Closed on 2026-12-20 (second pass)

- **Tenant-less fallback** (`runAgentLoop` with no tenant and no override):
  refused with `SpendBlocked("platform-off")` before any provider call,
  whatever the flags. No production caller used it; the loop test that did
  now asserts the refusal (key present and absent). Bench and other explicit
  callers pass `aiConfigOverride`.
- **Override paths bound to the route policy.** `runAgentLoop` takes
  `overrideSource` (the tenant link's own source). Takeover passes
  `byok-default` (its resolver only returns the tenant's BYOK link or keyless
  local endpoint); research cascade and compare candidates/debate pass
  `link.source` and the tenant id. A governed override is metered exactly
  like a chain link (worst-case hold, single send, settled receipt); an
  override without a source stays refused as platform.
- **Customer-key calls outside a run** (research, compare, cascade) under
  `PROVIDER_SPEND_CAP=true`: the customer's own key only, one wire request
  (single-send token, no retries), held against the tenant and company budget
  before the send (MAL-01, `session-holds.md`). A call that names no session
  goes out only while no such budget is set (`tenantBudgetSet`, fail closed).
  Flag off: unchanged.
- **No platform-imposed allowance.** `modelAllowanceMicros` replaces
  `Run.budgetUsd ?? 1` in the sequential executor, its step share and the
  manual rerun gate: the allowance is the customer's task budget (lower of
  run budget and job `maxUsd`); neither set = +Infinity. Malformed = 0
  (refuse). Paid-tool spend keeps its own rule (unset run budget refuses paid
  tools). The reservation accepts `remaining = +Infinity`; CASCADE drops the
  5 % floor when there is no budget, and the agent's `budgetUsdCap` bounds the
  first CASCADE / COMPARE leg in that case. `reservedProviderCall` itself now
  refuses any non-tenant source (`platform-off`).
- **Several models in one step** (CASCADE, COMPARE): the ledger counts turns by
  the step, not by the model. A further model begins with the turn the one before
  it left (`nextStepTurn` to `stepTurn`; a turn without a hold uses no number up),
  so each is reserved and settled once. The number comes only from the loop that
  ran just before in the same attempt: a step that is delivered again starts from
  zero or from its checkpoint, where a used turn is refused. When a further model is
  refused or fails, the step fails with that reason and keeps the answer that was
  paid for (`../pipeline/stopped-answer.ts`).
- **Paused between or in its models** the step goes on with the model it was at. The checkpoint of a further model carries the
  answers before it (`transcript.earlierModels`, `../pipeline/earlier-models.ts`), with the limits off too, so no finished model is
  asked and paid again. An answer without a list price is accounted for there: it does not stop the resume, any other such call does.
  Every checkpoint also says what the step has spent with which model (`transcript.spentBy`), in every mode. The record of a finished step
  (`modeDetail`) is written from it: each model has all its legs, and a model that the agent does not use any more, because its models or
  its mode were changed during the pause, stands in `otherModels`. So the costs add up to the cost of the step. When the agent's own
  limit is used up by then, a kept answer is the result (the record still names a further model that had begun); without an answer that
  can be chosen the step fails with `STEP_LIMIT_USED` (CALL_NOT_SENT; after an approved action RUN_BUDGET_EXHAUSTED_AFTER_ACTION), says
  what was done before, and keeps the answer it has.
  The kept answers belong to one mode; when the agent's mode was changed meanwhile, the step follows the new one.
- **Ambiguous failures** (`lib/hold-settlement.ts`): an hourly sweep (with
  the cap flag off it looks every hour and sweeps only while a hold is open) settles an open tenant-key hold older than 24 h at its
  own maximum, the pre-call worst case the gateway approved, recorded as
  `model.hold.settled-worst-case` plus the usual `model.spend`, and adds the
  same amount to the run and step cost (budgets treat settled holds as inside
  those costs; the failed turn never wrote its cost). A hold answered by
  another provider or model (`model.hold.identity-mismatch`, written when the
  identity check fails after send) is never auto-settled: its real cost may
  exceed the bound, so it stays open at its worst case for review (the marker
  write is retried three times; if all fail, the sweep can still close it at
  its worst case). Pages through all stale holds (5,000 per tenant per tick).
  A run/step cost that would overflow `Decimal(10,6)` makes that settlement
  fail and the hold stays open (fail closed). Idempotent, per tenant context.
  No provider readback (policy point 6).
- **Alias vs dated id after send**: `samePricedModel` accepts the requested
  id or its `-YYYYMMDD` / `-YYYY-MM-DD` snapshot when it resolves to the same
  price entry (or an exact entry with the same price, no tier override).
  Siblings and unpriced snapshots stay a mismatch: another vendor's dated id
  (e.g. OpenAI `gpt-4o-2024-08-06`) is unpriced in our table, so such a call
  fails after send and its hold stays open and flagged until the price table
  gets the exact dated entry (maintenance, see Worst-case pre-call price).
- **Web search on platform keys is OFF** (founder decision 2026-12-20
  15:58): `getSearchProvider` refuses (503) whatever TAVILY / SERPER / BRAVE
  keys the environment holds, so `web_research_deep` fails clearly and a
  research session ends FAILED before any search or model call. The provider
  classes stay for a future customer search-key route; hermetic tests drive
  the loop through `setSearchProviderForTests`, refused outside NODE_ENV=test.
- **5,000-run read cap**: period runs are read in pages of 5,000 and the
  settled-hold sums run per chunk (bind-parameter limit), with no ceiling.

## Pre-run quote and consent (MAL-02, `run-cost-quote.ts`)

Flag `RUN_COST_CONSENT` (OFF by default). Before a manual run the client asks
`POST /api/v1/pipelines/:id/cost-quote` with the same optional `budget` it
will send to `/run`; the playbook replay rules apply to both. For a plan card
it asks `POST /api/v1/jobs/cost-quote` with `message`, `workspaceId` and
`planHash`: the budget is the one `/jobs/start` sets itself, and the quote
names the `planHash` and no pipeline (the start creates it). The quote states:

| status | when | upperBoundUsd |
|---|---|---|
| verified | a task budget (job `maxUsd`) is set, `PROVIDER_SPEND_CAP=true`, and no provider risk | the budget, 6 decimals |
| unverified | a task budget is set but cannot be guaranteed (`unverifiedReasons`) | null |
| unbounded | no task budget | null |

Null is "no upper limit known" and is never shown or counted as zero; an
explicit zero budget is a verified `0.000000`, a different quote. The bound
is the task budget alone: tenant, company, project and agent monthly budgets
only tighten it, so the stated figure stays an upper limit while they move.
Under the cap flag every metered provider call takes a worst-case hold
against the run's job scope before sending (spend store; proven in
`run-cost-consent.db.test.ts`: a call whose worst case does not fit is
refused with reason `job` before the wire). That keeps spend inside the
budget only when the provider bills no more than the hold and reports all
it bills, so the quote is `unverified` when any provider row of the tenant
(tenant links and member keys, provider and base URL only) is:
`DEEPSEEK` (reasoner output may pass
max tokens; an overrun halts only after the money is spent), `CUSTOM` (not
metered), a cloud row with its own base URL (a proxy our price table does
not describe), or a provider name we do not know. `spend-cap-off` is the
reason when the cap flag is off (budget checked only between steps).
OLLAMA / LMSTUDIO on their default or a loopback / private-network base URL
are the customer's own hardware, not provider spend; pointed at a public
host they may be a paid service, so `provider-local-remote-base-url`.
`GOOGLE` stays a risk (`provider-google-price-unconfirmed`): Google's price
page no longer lists the 1.5 models of our price table, and higher tiers for
long prompts are not in it. Thinking tokens (`thoughtsTokenCount`) are counted
as output, tool-use prompt tokens as input, and a `totalTokenCount` above the
parts we know makes the usage incomplete.
A digest pipeline is quoted at its own ceiling when that is below the budget:
the runner holds the run to it (`digest-run-budget.ts`).
`PROVIDER_SPEND_CAP` is read by the API process for the quote and by the
run worker for enforcement; both run in one process today (`index.ts`
starts the runner), so a deployment must not set them apart.

With the flag on, `POST /pipelines/:id/run`, `POST /pipelines/:id/paired-review`
and `POST /jobs/start` need `costConsent: { quoteId, upperBoundUsd }` echoing
the current quote exactly. Missing consent: 409 `cost-consent-required`; a
quote that changed (budget, person, pipeline edit, plan, cap flag, provider
risk) or ran out: 409 `cost-consent-stale`; malformed: 400
`cost-consent-invalid`. Each refusal carries the fresh quote in
`details.quote` and happens before the quota claim and before any Run. A
repeated `/jobs/start` with the same idempotency key starts nothing and needs
no consent. With the flag off, `/jobs/start` and `/paired-review` refuse the
field like any unknown one and `/run` ignores it.

The quote id is a SHA-256 over version, tenant, user, pipeline and its
`updatedAt` (or the plan hash), the time window, status, amounts and reasons.
It is stateless: a window is 5 minutes and the start accepts the current one
and the one before, so a quote lives 5 to 10 minutes, until its `validUntil`.
Clients count 5 minutes or less from the arrival on their own clock and never
compare `validUntil` with it; a quote that ran out here is answered as stale.
The facts are read again at the start, so any change makes it stale at once.
It is not a secret and not one-time: consent is the person's own client
echoing what it showed, and a client could always fetch and echo a fresh
quote, so a keyed token would add no proof of a human decision; that proof is
the client UI's job.

The approved quote is stored in `run_cost_consents`, in the transaction that
creates the run (no run without it, no consent without its run; immutable);
`run.start` activity records of pipeline runs carry it too. `GET /runs/:id`
returns it with the flag on as `costConsent: { status, upperBoundUsd,
taskBudgetUsd, consentedAt } | null`; null = no recorded consent.

The worker checks before any step (`costConsentRefusal`): a run approved with
a `verified` limit ends FAILED when the cap flag is off, the tenant has gained
a provider risk since, or a claimed handoff of the run (`handoff_ledger`) goes
to an address the limit does not cover: `CUSTOM`, or `OLLAMA` / `LMSTUDIO` on a
public host. `run.error` then starts with `cost-limit-not-enforced:`, so
clients can show their own text. The same check (`assertCostLimitEnforced`,
409 `cost-limit-not-enforced`, with the flag on) stands before anything is
written in `/runs/:id/resume`, `/retry` (no attempt is used), `/continue` (with
the target, before the claim: the handoff stays open for another one) and a
step rerun, which bypasses the worker. The approval of a handoff checks before
the claim, but after the decision is stored: it answers 200 with
`claimFailed: true`, the run stays stopped and the handoff stays open. Consent
to an unverified or missing limit promises nothing and is not checked. The
providers are read anew for every agent loop (each step, manager and worker),
and the check follows that read: a provider added during a job is refused at
the next loop, and a loop already working keeps the ones it was checked with.

A run approved for a digest stores the approved ceiling as its own budget, so
raising or removing the digest's ceiling later does not move it.

Starts without a person at the screen (webhook, schedule, marketplace) are not
asked and store no consent; their budgets are the limits. A job from Telegram
uses the start of the plan card and has no way to show a quote: with the flag
on it is refused (`cost-consent-required`) and nothing starts.
`/cost-quote` is rate limited (60 per minute, each route). The advisory
per-run estimate beside the bound stays the existing `GET /:id/cost-estimate`.

## Client usage reports (MAL-01 c, `usage-report-router.ts`, `lib/usage-report-store.ts`)

All routes are 404 unless `PROVIDER_SPEND_CAP=true`; tenant and person come
from the session, never from the body.

`POST /api/v1/spend/usage-reports`, body `client-usage-report.v1`:

| Caller | May report |
|---|---|
| ADMIN, OWNER (`billing:budget`) | any company, project, agent, run of the tenant |
| MEMBER, with `scope.runId` (and its `projectId`) | a run they own (`runs.owner_user_id`), while a member of its company; `agentId` only if that agent has a step in the run |
| MEMBER, without `scope.runId` | `route: "tenant-key"` only, `scope: { companyId }` only (no project or agent), for a company they belong to; a key registered with the server is not needed |

A client may add `cacheWriteTokens` and `cacheReadTokens`, the parts of its
`inputTokens` the provider wrote to or read from its cache; together they are at
most `inputTokens`. They are part of the report's fingerprint; a report without
them keeps the one it always had.

Answers: 201 `recorded`, 200 `duplicate` (both with `costMicros`, a string or
null = unknown), 400 `invalid`, 404 `unknown-scope` (also for a scope the
member may not use), 409 `conflict`, 429 `quota`. A client must use random,
unguessable call ids (they are unique per tenant) and resend the identical
report on retry. At most 10,000 new rows per tenant and 2,000 per member in a
rolling 24 h; a redelivery is still answered when full, as long as the member
may still use that scope (after leaving the company or losing the run
it is 404, though the first report stays counted). A member's
report is `invalid` above 2,000,000 tokens in either direction, and `quota`
while 20 of their own unknown-cost reports of this month are unsettled (send
it again after they are settled). More than 240 requests per person per minute
answer 429 with an `error` body instead of `status`. Each new row is written
under the tenant's spend fence, so the quota is exact and an admission never
reads between a check and its insert. Every new row writes a `usage.report.record`
activity row naming the reporter.

`GET /api/v1/spend/usage-reports?companyId=<id>&(runId=<id>|source=<prefix>|callId=<id>)[&after=<callId>]`
(EK2-08): the stored reports of a run, of everything whose call id starts with
`<source>.` (16 to 160 characters, no `_`), or of one call, ordered by call id,
100 per page: route, provider, model, tokens, and `costMicros` as the ledger
counts it (`costSource` `priced`, `settled` or `corrected`; both null = unknown). ADMIN: any
company of the tenant. MEMBER: a company they belong to and, by run, only a run
they own (otherwise 404 `unknown-scope`); by source or call, only the reports
they sent. Reports of somebody else are left out without a word, so they cannot
be told from none. No stored row is an empty list, not an error.

`GET /api/v1/spend/usage-reports/unknown-cost?after=<callId>` (ADMIN): the
tenant-key reports of unknown cost, newest first, 100 per page, with
`reportedBy` and `settledCostMicros`.

`POST /api/v1/spend/usage-reports/:callId/settlement` (ADMIN), body
`{ version: "usage-report-settlement.v1", costMicros: "<digits>", reason }`:
states the real cost of that one report. 201 `settled`, 200 `duplicate` (same
cost again), 409 `conflict` (another cost) or `cost-known`, 404
`unknown-report`. The report row stays unknown (it is immutable); the
statement is a `usage.report.settle` activity row with person, reason and the
report's fingerprint, and counts as spend in the month the report was
received. It is final. An unreadable or mismatched statement refuses metered
calls instead of being skipped.

`POST /api/v1/spend/usage-reports/settlements` (ADMIN), body
`{ version: "usage-report-settlements.v1", settlements: [{ callId, costMicros, reason }] }`:
1 to 100 different reports, each decided on its own by the rules of the single
settlement. Answer 200 `{ version: "usage-report-settlement-results.v1",
results: [{ callId, status, … }], remaining }`; `remaining` counts the reports
that still wait.

`GET /api/v1/spend/usage-reports/known-cost?after=<callId>` (ADMIN): the
tenant-key reports whose cost is known, newest first, 100 per page, with
`costMicros`, `settledCostMicros` and `correctedCostMicros`.

`POST /api/v1/spend/usage-reports/:callId/correction` (ADMIN), body
`{ version: "usage-report-correction.v1", expectedCostMicros, costMicros, reason }`:
replaces the cost that counts for a report of known cost (priced, settled or
corrected before). `expectedCostMicros` is the amount the administrator saw: when
another amount counts by now, the answer is 409 `conflict` with the current
`costMicros`, so an administrator never replaces an amount they did not see (it
compares the amount, not the revision). 201 `corrected`,
200 `duplicate`, 409 `cost-unknown` (settle it instead), 404 `unknown-report`.
The report row is immutable; every correction is a `usage.report.correct`
activity row and the newest one counts, in the month and the scopes of the
report. Readers get `costSource: "corrected"`. An unreadable correction refuses
metered calls instead of being skipped.

`GET /api/v1/spend/usage-reports/unusual-cache?after=<id>` (ADMIN): calls whose
client said practically the whole prompt was read from the cache, newest first,
100 per page: call id, person, `source` (`report`, or `hold` for the close of a
session hold; a call that did both can stand there twice), model, counts,
`costMicros` and `withoutCacheMicros`. Rule (`unusualCacheRead`): from 1,024
input tokens on, fewer than 8 of them not read, and the call costs less for it.
The mark is a `usage.cache-read.unusual` activity row with ids and counts; the
call is stored, priced and answered as any other. The amounts are those of that
moment: a later correction, or a report that took the hold's place, does not
change the row. An administrator who doubts a report can correct it (above); a
hold closed without a report cannot be corrected, only the budget raised.

A share alone would not do. The next turn of a chat adds the last answer and a
new message, and only that is not read:

| Prompt | New in this turn | Read | Marked |
|---|---|---|---|
| 20,000 | 300 | 98.5% | no |
| 200,000 | 300 | 99.85% | no |
| 400,000 | 60 (a small tool step) | 99.985% | no |
| any, from 1,024 on | fewer than 8 | up to 100% | yes |

Counted in `route-policy.test.ts`, with whole blocks of 64 or 128 tokens read: a
chat of 400 turns (to more than 400,000 tokens) and 3,000 small tool steps (to
more than 300,000), at least 40 new tokens in each: none marked, while most were
read to 99% and more, so a rule by share would have marked them. The very
same prompt sent again is marked when it ends just behind a block: 1 in 16
(blocks of 128) or 1 in 8 (blocks of 64). So a mark is a reason to look, not a
proof; and a client that leaves a few tokens more unread, or reports fewer
tokens, is not found by it.

`GET /api/v1/spend/usage-reports/refused?after=<id>` (ADMIN): reports a cap
turned away (`usage.report.refused` activity rows): call id, person, provider,
model, tokens, `reason` (`tenant-daily`, `member-daily`, `open-unknown`,
`token-cap`) and `storedSince`, true once the same report was accepted after all
(other content under the call id does not count). One row per report and person, at most 200 per person in 24 hours. The refused
client gets the same `reason` and `traced` (false when that limit is reached).
A trace is never counted as spend: it is an unverified claim.

A MEMBER whose key exists only on their own machine may report outside a run
too: the report counts, and its activity row says `keyRegistered: false`.

Known limits: one open unknown-cost report of any member stops budgeted metered
calls in the whole tenant, other companies included, until an administrator
settles it. Token counts are the member's claim, so inflated reports can fill a
budget until an administrator corrects them; the reporter is named, and
removing the member from the company stops further reports. The comparison of a
goal's cost with the CLI's own record uses the stored cost, not a correction.

## Member keys (EKP-03 c, `services/member-key-route.ts`)

Active only with `MEMBER_PROVIDER_KEYS=true` and `PROVIDER_SPEND_CAP=true`; with
the first one off nothing below is read or written.

- **When.** A governed loop whose company chain starts with a cloud provider
  the run owner holds a key for, at the provider's own address. The key replaces
  the credential only: provider and model stay the company's choice. A local
  default or a company proxy (`baseUrl`) is never replaced. A tenant with no
  provider row runs on the owner's key that fits the agent's model, or their
  only key.
- **Never another payer.** The first choice is written once to the run
  (`runs.member_payer_user_id`, `member_payer_provider`; the database refuses a
  change and any payer who is not the consenting owner) and logged as
  `run.member_key.bound`. From then on each loop uses that
  member's key or stops with `member-key-unavailable`: key revoked, consent
  withdrawn, owner changed, takeover on a company link, local CLI, company
  default changed to another provider, spend cap off. One link, no failover, no
  handoff. Inside such a loop the transport refuses every config that was not
  released for this send, so a model call made by a tool cannot use the
  company's key either (`web_research_deep` is refused before it starts;
  the call can still have asked for approval and keeps its paid-tool reservation). A loop that
  began on the company's link checks the record before every turn and stops
  once another loop of the run was paid by the member. The key is sent to the
  provider's own address only, never over a redirect to another host, and not
  at all while `DEBUG=true` makes the Anthropic SDK print headers.
- **Consent.** `runs.owner_consent_user_id` and `owner_consent_plan_hash` say
  who last accepted paying and for which steps (`services/run-consent.ts`). The
  owner's start, assignment to themselves, retry, resume, continue or restarting
  approval writes both; the same act by anybody else empties both. The hash is
  compared before every send with the steps the queue job loaded (it works from
  that copy to its end), or with the live steps outside a job. The owner's own
  plan edit or restore moves their consent on waiting runs to the new steps; a
  running job goes on with the old steps and the old consent; when it then waits
  for an approval, the owner's approval accepts the new steps, somebody else's
  does not. A run without
  consent whose owner holds a matching key stops with `member-key-unavailable`,
  also one that was started while `MEMBER_PROVIDER_KEYS` was off: the owner's
  retry or resume starts it again. A failed run can be retried only with
  `JOB_STATE_DUAL_WRITE=true`: that switch goes on before `MEMBER_PROVIDER_KEYS`.
  The columns are in no answer of the API.
- **Whose act.** The log must say the same as the consent. The key is released only by `useRunOwnerProviderKey`, per
  send, after the hold, under the run, membership, consent and owner locks. A
  run assigned, retried, resumed or continued last by someone else, restarted
  from a stopped or paused state by someone else's approval, a step rerun
  by someone else, or steps someone else changed after the owner's last act, is
  refused until the owner acts on the run themselves. The owner's own later
  assignment, retry, resume, continue or restarting approval is that act, also
  after someone else handed the run to them. A retry opens a new step row, so it
  never meets the hold that the refusal cancelled. Approving a step of a run
  that is still waiting for it is a decision, not a restart, and is allowed.
- **Disabled pipeline.** Never spends a member's key. A manual run on one is not
  bound to a member and is served by the company's chain as if no member key
  existed (a company without a provider row has none, so the run fails); a run
  bound before the pipeline was disabled stops until it is enabled again.
- **Trace.** A failed unpriced send that may have been charged writes
  `model.cost.unknown` with `answered: false`, as on the company's key; when that write fails too, the server log carries it
  with ids only. Run cost attribution v1 (`RUN_COST_ATTRIBUTION`) names such
  turns `keySource: member`, `payer: member`.
- **Budgets.** The hold counts in tenant, company, project, agent, run and job
  scopes like a company-key hold, and is settled or left open by the same
  rules. The authority requires the member's key row for this route and the
  company's row for tenant-key; neither stands in for the other.
- **Models.** `TEAM_MODEL_POLICIES` applies unchanged: it judges provider and
  model of each turn, whoever pays.

Known limits: an owner's retry, resume or start accepts the steps as they are at
that moment; the request does not say which plan the screen showed. A company send already checked when another loop records the
member as payer still completes; the next one is refused. A company without a
provider row keeps the recorded provider for the whole run. Turning `MEMBER_PROVIDER_KEYS` off mid-run also turns the
recorded choice off (operator act). A takeover on a run that has not used a
member key yet goes to the link the takeover names. Integration tools (for example
`generate_image`) keep using the company's integration key: they are not model
calls of the loop. Steering and chat messages from other members, and agent
prompt edits, reach a member-paid run; they are logged and bounded by the
budgets.

## Pause and rerun

- **A pause around a reservation is a pause.** When the run went to `PAUSED` or `WAITING_APPROVAL` before the call was sent, nothing is sent, an
  open reservation is given back and the step is parked; after the resume it reserves again under a new call id. A stop, a cancel or a used-up
  limit stays a refusal and ends the step. Each reservation given back uses one of the turns a run may take.
- **The rerun of a step on a run that is over reserves like any other step**: one reservation for each turn, settled with the turn, under the
  same limits. The run keeps its ended state. The database accepts a reservation for a run on `RUNNING`, or on `FAILED` or `COMPLETED` when
  the row of the attempt carries `rerun_claim` equal to its `started_at` (`guard_spend_hold`, migration `20261226170000_rerun_claim`). The
  executor writes the mark when it creates or takes up the row and takes it off when the attempt ends. A mark that stays behind counts for
  nothing: the step is no longer `RUNNING`, or has another claim time, or its process is gone and nobody works with that claim. The
  server also compares the run with the one the person saw
  (`modules/run/rerun-stand.ts`): cancelled, started again, or started again and ended since, the rerun is refused.
- With the switch on, only the newest attempt of a step can run again, and the cost of a rerun is added to its run (`step-rerun.ts`): the
  limits count spend without a reservation from the run and step costs. If the run was started again meanwhile, that pass has already
  counted the rows: then the run cost is only raised to the sum of its rows and the cost no row explained before (run-budget.md, "Step
  reruns").
- **With `RUN_LOOP_BUDGET` on**, a rerun counts its turns and messages like any other step, and goes on where the run ended: the ceilings
  (`RUN_MAX_TURNS`, `RUN_MAX_AGENT_MESSAGES`) hold for the run, not for each attempt. `run_loop_receipts` takes a receipt in the same stand
  as `guard_spend_hold` (`guard_run_loop_receipt`, migration `20261226200000_rerun_loop_receipts`); a receipt names no step, so which attempt
  works is checked by the server (`lib/run-loop-store.ts`).
- **A used-up ceiling refuses a rerun**, the one of the turns and the one of the messages (a rerun sends no message, but the run is over for
  it as well; a ceiling of 0 messages does not refuse a run that never sent one). A retry (`POST /runs/:id/retry`) keeps the run and its
  receipts: used-up turns refuse it too, used-up messages refuse its next message. The step ends as `FAILED` and says that the limit is reached and that the job has to be started as a new run
  (`loopRefusal` in `spend-stop.ts`; the web app shows it in its own languages). A run whose ceilings were changed since is refused too.
- **Still refused:** a rerun on an ended run paid with a member's own key (`MEMBER_PROVIDER_KEYS`). The key is handed out only while the run is
  `RUNNING`; the reservation is cancelled, nothing is sent, the step says `FAILED`.
- **What the mark does not prove:** that a person asked. The server role writes `run_steps`, so the database checks state and claim time only.

## Remaining gaps (recorded, not done here)

1. **Hierarchical loops** (manager / worker) still run with the loop's
   built-in `budgetUsd = 1.0` default per loop; the job budget governs
   delegations. Threading `modelAllowanceMicros` there is the same change as
   the executor's.
2. **Agent budget storage**: closed by AJS-03 b (`agents.monthly_budget_usd`,
   read by the spend store through `scope-limits.ts`).
3. **Run-less holds**: closed by MAL-01 for research, compare and chat
   (`session-holds.md`). Evaluations and the builder name no session and stop
   while a budget is set.
4. **Server store for client UsageReports**: MAL-01 b (2026-12-21) wired
   `usage_reports` (schema batch 1): `lib/usage-report-store.ts` and
   `POST /api/v1/spend/usage-reports` (404 unless `PROVIDER_SPEND_CAP=true`).
   Strict `client-usage-report.v1` (route, provider, model, token counts or
   null, scope ids; any extra field such as a prompt, key or client cost is
   refused); the server prices the call from its own price table (unpriced or
   missing usage = cost null, never zero); accept-once by a server-side
   fingerprint (identical = duplicate, different = conflict); every scope id
   must belong to the tenant. Who may report and the quota: "Client usage
   reports" above. The tenant-key authority adds known client
   cost to the tenant/company/project/agent/run spend of each admission, and
   refuses while a tenant-key client call of unknown cost sits anywhere in the
   tenant's period (or on this run) and a customer budget applies, the
   agent's included (fail closed: until an administrator settles that report,
   the month ends, or the budget is removed). A retry must resend the identical report (same
   `reportedAt`), else it is a conflict. Still open: token counts are the customer's
   own claim (they can only tighten the customer's own budget). Reservation
   before a client call: `session-holds.md`.
5. **Media and voice** (`media.service.ts`) use the tenant's own keys but are
   not metered; with `PROVIDER_SPEND_CAP=true` they stay refused (409).
6. **Flag-on regressions (fail closed)**: a governed error does not fail over
   to the next link or downgrade to prompt tools; a step with an
   answered turn of unknown price breaks the settled-prefix check on resume (not the finished answer of an
   earlier model of the step, which the checkpoint carries; turns
   sent while the cap was off do not: the saved checkpoint stands beyond them,
   unless the cap had given a reservation of that same turn back); RUN_LOOP_BUDGET counts only
   priced turns; image content would break the byte bound (text only today);
   Deepseek-reasoner output may exceed max tokens (overrun halt).
7. **Bench** (`/bench`, operator-only) dials env-keyed overrides with no
   source: refused under the cap flag, unchanged with it off. It is not a
   call on behalf of a customer. The local CLI mode (`LLM_PROVIDER=local`,
   development only) runs before the tenant-less refusal and on the server's
   own CLI account; it is not a production route.
9. **Run-initiated research / compare budgets**: outside a run only tenant
   and company budgets are checked. When the run that started the session has a
   task, project or agent budget of its own, the call is refused (`run-budget`),
   because that budget is measured per run and cannot see it.
10. **Period read cost**: every metered turn compares the month's run and step
   costs with their own settled holds, one statement for each scope
   (`lib/uncovered-cost.ts`). A materialized period total would remove it.
11. **Cap switched on over work that waits**: a step can have turns from before
   the cap and settled ones after it. If its worker dies between a settlement
   and the write of the step cost, that one call hides in the older cost of the
   same step; in a run with a manager also in the manager's older cost, which
   stands on the run (there one call of each worker at work). A turn that is out at the moment of the restart is sent again, as
   without the cap: let the workers drain first. A manager's own cost stands on
   its run, not on a step, so the month of the manager's agent does not show what
   it spent before the cap; run, project, company and tenant do. RUN_LOOP_BUDGET
   does not count turns and delegations from before it. A paid tool counts for
   the monthly scopes through the step cost it was added to; its spend row itself
   counts for the run and the job only. Under the cap none is sent, except a
   priced connector call with CAPPED_CONNECTOR_CALLS, whose spend row counts for
   every scope from the start (`../marketplace/connector-spend.md`).
8. **Provider-side budget on platform keys** (enforcement B): a provider
   account step for the founder or release owner.

## Client session holds (KOD-10)

A client session on the customer's own key can reserve one call before it sends
it, so devices side by side cannot pass a budget together: `session-holds.md`.

## Measured use beside the quotas (EK4-06, GET /api/v1/quotas)

HOSTED_USAGE_METER=true on api and worker (default off: 404, nothing written). A
report only: no limit, no admission, no bill. ADMIN and OWNER.

- hosted_usage holds one number per tenant, measure and UTC day. No quota exists.
  - CPU time of the dedicated worker process, shared evenly between the runs active
    at that moment (Node cannot tell them apart). When the API process works on the
    queue itself (SEPARATE_WORKER off, the default) it is not measured.
  - Notifications handed to the push service, delivered or not, paired ones too.
  - Once a day the size of the generated media in the database.
- The answer covers this UTC month. CPU and notifications are sums, stored bytes
  are the latest sample (storedOn). null with not-measured means no measurement,
  never zero. A failed write is logged and never fails a run or a notification.
- Routes hold what the spend store and the reports of the customer's own tools
  know: settled holds of this month and open holds of any month at their worst
  case. Reports stand under tenant-key, also for a member's key. Run costs from
  before the spend store and paid tools are not in the routes. Subscription and
  local calls are not listed. routes null: PROVIDER_SPEND_CAP is off, so spend
  was not measured.
- The monthly budgets of the tenant and of its companies are counted as the
  enforcement counts them (run costs or holds, whichever is larger, with reports
  and session holds). Project and agent budgets are not compared.
  unreadableBudgets lists budgets under which every call is refused;
  companiesNotCompared counts the companies beyond the first 100.
- A call without a price turns within into within-lower-bound. valid false means
  the measurement itself could not be read; nothing may be concluded from it.
