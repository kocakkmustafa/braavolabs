# MCP connector tools: same budget and approval rule (ENT-06, BRA-489)

Flag: `MCP_SPEND_PARITY` (default OFF). With it off nothing below runs and connector tools behave as before.

## Rule

A connector install with a spend cap (`tenant_connectors.spend_cap_usd`) is **priced**: its tools can cost the customer money.
Under the flag each tool of a priced install is a paid tool, the same kind as the built-in paid tools (BRA-227):

- meta: `estimateCostUsd` = min(cap, 100 USD) per call (fixed for a given cap, so an approval card and its replay hash the same
  amount), `paidBy: "tenant"`, `moneyTouching`, `requiresApproval`, risk high;
- the executor then runs it only on the governed path: exact-action approval grant, the run's budget share (estimate must fit the
  remaining budget), the per-run paid call cap, a fixed per-minute limit (`MCP_CONNECTOR_PAID_CALLS_PER_MINUTE` = 5 per tool
  name and tenant), a spend row before dispatch, a result row after it, and settlement from the cost the connector reports
  (min(reported, estimate); no report keeps the estimate counted);
- outside that path it is refused, text for text the same as other paid tools: no budget share, not sequential, hierarchical,
  provider spend cap. Where the path cannot exist (`EXACT_ACTION_APPROVAL` off, or `PROVIDER_SPEND_CAP` on) a priced tool is not
  offered at all, and the connector itself refuses a stale offer before any credential is decrypted;
- before the wire a priced call reports a definite failure (`status: "FAILED"`), after it an unknown outcome on transport errors
  (`status: "UNKNOWN"`) and a failure when the server answers with an error, so the spend record settles it correctly;
- a tool offered at one price and called at another (cap changed in between) is refused.

An install **without** a cap is unpriced and keeps its risk meta. If one of its calls still reports a cost, money was spent
outside every budget: an `mcp.cost.unpriced` activity row records it (with the run and step), and the install is capped at what
it has spent so far. Every later call is refused until an admin sets a cap, which makes the connector priced and governed.

## Public API and webhook work

Runs started by hand (`POST /pipelines/:id/run`), by `POST /jobs/start` or by a signed webhook all claim one run from the quota
before a run row exists, and the executor never reads the run's origin: the paid-call spend limit (`loadSpendBudget`: run budget
and job budget) and every paid-call refusal are the same for all of them (`ent-06-parity.db.test.ts` P3 on database rows,
`ent-06-b-run-budget.db.test.ts` R1 and R2 through the three HTTP routes). Model calls are governed separately by MAL-01's provider
authority, also origin-blind. `runs.budget_usd` is written only behind `RUN_BUDGET_SOURCE` (default OFF, `spend-cap/run-budget.md`);
a run without a budget has every paid call (built-in or connector) refused with "no budget": equal and fail closed.

## Pinned path (`MCP_RUN_AUTHORITY`)

With both flags on, a priced tool is bound with the same paid meta. It asks with a card scoped to its agent, step, install and
authorization revision; only the replay of that approval spends it, in the same transaction as the budget reservation. The executor
hands the connector the amount it reserved with the one-shot dispatch permit; a call without a reservation, or at another price, is
refused before credentials are read. Only a tool's own error result is recorded as failed; every other error after approval, a lost
connection, an HTTP or a protocol error, is recorded as unknown and never repeated.

A priced tool needs the role and plan of a money-touching tool at bind time too, so a MEMBER's run cannot bind it. The separate
issuer process (`scripts/mcp-issuer.ts`) runs the same check: give it the same `MCP_SPEND_PARITY` value as the API.

## Known gaps

- Priced means "has a cap". A connector without a cap that charges money is governed only after its first reported cost
  (calls already in flight at that moment pass); one that never reports a cost is never detected.
- The per-call estimate is the whole cap (stable approval hashes), so the install cap is not a hard ceiling: the last call can
  overshoot it by up to one estimate, and parallel calls are limited only by the minute limit (5 per tool name, per profile).
- A reported cost above the estimate is recorded (`mcp.cost.over_estimate`) but the run budget counts only the estimate.
- Refusals before the wire after approval (decrypt, OAuth refresh, scope, pin checks, the provider identity probe) keep the
  estimate counted and the approval spent, as for every paid tool, and are reported as "was run and failed" although nothing was sent.
- The estimate is the whole cap and the replay charges it before the cost is known: a cap equal to the run budget lets the approved
  call run and then stops the step with "Run budget exhausted after paid replay".
- A lost connection reads "outcome unknown, do not repeat" but loses the reconnect advice an unpriced call gets.
- Pinned path: a call that reports a cost updates `tenant_connectors.spend_usd`, and the source revision covers the whole row
  version (`observeMcpTarget`, `xmin`). Every binding of that install, for every agent, account and tool, is then stale and must be
  issued again. Cards already approved under the old revision can never run ("expired, already used or changed"), and a parallel
  call that had already reserved is refused at its last check with its approval and estimate spent. All of it fails closed. An exact
  fix needs a schema change (separate spend counter or an authority revision column).
- Pinned paid cards carry no pending advisory (`approval/pending-advisory.ts` leaves out cards that are both scoped and paid).
- Plan tier, store-sandbox and provider-key run-time gates apply only to the four built-in paid tools (`paidExternalCall`).
- The webhook route writes no `run.start` activity row like the manual route does (left for a later item).
