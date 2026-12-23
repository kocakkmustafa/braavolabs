# MCP connector tools: same budget and approval rule (ENT-06, BRA-489)

Flag: `MCP_SPEND_PARITY` (default OFF). With it off nothing below runs and connector tools behave as before.

## Rule

A connector install with a spend cap (`tenant_connectors.spend_cap_usd`) is **priced**: its tools can cost the customer money.
Under the flag each tool of a priced install is a paid tool, the same kind as the built-in paid tools (BRA-227):

- meta: `estimateCostUsd` = what is left of the cap, in whole cents, at most 100 USD per call; `paidBy: "tenant"`, `moneyTouching`, `requiresApproval`, risk high;
- the executor then runs it only on the governed path: exact-action approval grant, the run's budget share (estimate must fit the
  remaining budget), the per-run paid call cap, a fixed per-minute limit (`MCP_CONNECTOR_PAID_CALLS_PER_MINUTE` = 5 per tool
  name and tenant), a spend row before dispatch, a result row after it, and settlement from the cost the connector reports
  (min(reported, estimate); no report keeps the estimate counted);
- outside that path it is refused, text for text the same as other paid tools: no budget share, not sequential, hierarchical,
  provider spend cap. Where the path cannot exist (`EXACT_ACTION_APPROVAL` off, or `PROVIDER_SPEND_CAP` on) a priced tool is not
  offered at all, and the connector itself refuses a stale offer before any credential is decrypted;
- before the wire a priced call reports a definite failure (`status: "FAILED"`), after it an unknown outcome on transport errors
  (`status: "UNKNOWN"`) and a failure when the server answers with an error, so the spend record settles it correctly;
- a tool offered at one price and called at another (cap changed in between) is refused;
- the approval is bound to the amount. When another call spends in between, less is left, the approved call no longer matches and must
  be asked again. The reservation locks the install's spend row, reads what is left once more and refuses while another paid call of
  the same install has no result yet (at most 10 minutes, `CONNECTOR_CALL_OPEN_MS`). So approved calls never add up to more than the cap;
- plan tier and store sandbox refuse as for the built-in paid tools, before a card and at the replay. **Every plan has `paid: false`
  today** (`TOOL_TIERS_BY_PLAN`), so no priced connector tool runs until the founder opens that tier. The provider-key check is not
  used: a connector brings the install's own credential, checked before anything is sent.

An install **without** a cap is unpriced and keeps its risk meta. If one of its calls still reports a cost, money was spent
outside every budget: an `mcp.cost.unpriced` activity row records it (with the run and step), and the install is capped at what
it has spent so far. Every later call is refused until an admin sets a cap, which makes the connector priced and governed.

## Public API and webhook work

Runs started by hand (`POST /pipelines/:id/run`), by `POST /jobs/start` or by a signed webhook all claim one run from the quota
before a run row exists, and the executor never reads the run's origin: the paid-call spend limit (`loadSpendBudget`: run budget
and job budget) and every paid-call refusal are the same for all of them (`ent-06-parity.db.test.ts` P3 on database rows,
`ent-06-b-run-budget.db.test.ts` R1 and R2 through the three HTTP routes, `ent-06-e-whole-path.db.test.ts`
through routes, queue and worker with every switch on). Model calls are governed separately by MAL-01's provider
authority, also origin-blind. `runs.budget_usd` is written only behind `RUN_BUDGET_SOURCE` (default OFF, `spend-cap/run-budget.md`);
a run without a budget has every paid call (built-in or connector) refused with "no budget": equal and fail closed. Starts by hand
and by webhook both write a `run.start` activity row.

## Pinned path (`MCP_RUN_AUTHORITY`)

With both flags on, a priced tool is bound with the same paid meta. It asks with a card scoped to its agent, step, install and
authorization revision; only the replay of that approval spends it, in the same transaction as the budget reservation. The executor
hands the connector the amount it reserved with the one-shot dispatch permit; a call without a reservation, or at another price, is
refused before credentials are read. After the request was sent, only a tool's own error result is recorded as failed; a lost
connection, an HTTP or a protocol error is recorded as unknown and never repeated.

A priced tool needs the role and plan of a money-touching tool at bind time too, so a MEMBER's run cannot bind it. The separate
issuer process (`scripts/mcp-issuer.ts`) runs the same check: give it the same `MCP_SPEND_PARITY` value as the API.

## Where the running cost is kept (ENT-06 d)

`connector-spend-store.ts` is the only reader and writer of an install's running cost. It is a total since the install, not a monthly
amount. All readers (tool list, call check, authority query, pinned bind, `GET /installed`) use `tenant_connector_spend`; the migration
gave every install a row with the amount it had, also 0. A row that cannot be seen counts as "cap reached", never as 0. The table's
policy shows nothing without a tenant, so the store binds the tenant itself (queue workers run without one), and so does the pinned bind.

`CONNECTOR_SPEND_TABLE` (default OFF) moves the writer:

- off: a cost raises `tenant_connectors.spend_usd`; the trigger `mirror_connector_spend_update` carries the difference to the new table
  in the same statement. Spend written after the migration, by old or new code, is therefore in the new table once;
- on: a cost raises the new table only. The old column stands still.

Never both for one cost: the trigger would count it twice. Processes with the flag on and off can run side by side, because every
reader looks at the new table.

Order of deploys:

1. the migration `20261222110200` (before the code, as every migration), then `mcp-issuer-grants.sql` for the issuer role;
2. this release with the flag off, on every API, worker and issuer process. No older release may still run: it would check the cap
   against the old column;
3. in a later deploy the flag on, same value for API and worker (`ENV/compose.prod.yaml` passes it to both, default `false`). Never in the deploy that
   brings this release: old processes would still run beside it.

Way back: turn the flag off, nothing else is needed while this release or a later one runs. To go back to a release that reads the old
column: flag off everywhere; wait until every process that had it on has ended; run
`psql -X -v ON_ERROR_STOP=1 -f packages/db/scripts/connector-spend-copy-back.sql` as the table owner (its last line must print 0);
deploy the old release; run the script once more. The copy changes the install rows, so MCP bindings must be issued again.

## Known gaps

- Priced means "has a cap". What a connector without a cap charges cannot be known before its first report: it is governed only after
  that (calls already in flight pass), and one that never reports a cost is never detected. Set a cap to govern it from the start.
- The same holds for a priced one: the cap counts what the connector reports. A call without a report, or with an unknown outcome,
  counts in full in the run budget and the monthly limits, but not in the install's total.
- A reported cost above the estimate is recorded (`mcp.cost.over_estimate`) and raises the total beyond the cap; the run budget counts
  only the estimate. Nothing can stop a provider from charging more than it was allowed.
- A cost whose write failed for good is kept as an `mcp.cost.unrecorded` activity row (install, amount) and the cap does not count it.
  After a lost database answer the write may have happened all the same; it is not repeated, so that nothing counts twice.
- The cost is what the result says under `_meta.costUsd` or `meta.costUsd` (US dollars). The protocol has no cost field of its own: a
  connector that reports it elsewhere counts as one that reports nothing.
- Refusals before the wire after approval (decrypt, OAuth refresh, scope, pin checks, the provider identity probe) keep the
  estimate counted and the approval spent, as for every paid tool, and are reported as "was run and failed" although nothing was sent.
- The replay charges the estimate before the cost is known: when the rest of the cap equals the rest of the run budget, the approved
  call runs and the step then stops with "Run budget exhausted after paid replay".
- A lost connection reads "outcome unknown, do not repeat" but loses the reconnect advice an unpriced call gets.
- Pinned path with `CONNECTOR_SPEND_TABLE` off: a call that reports a cost updates `tenant_connectors.spend_usd`, and the source
  revision covers the whole row version (`observeMcpTarget`, `xmin`). Every binding of that install is then stale and must be issued
  again; cards approved under the old revision can never run. It fails closed. With the flag on the cost is outside that row and the
  binding lives on until it expires, the cap is reached or the install really changes.
- Pinned path: a binding lives five minutes at most (check on `mcp_binding_grants`). A card that is approved after that cannot run and
  spends nothing; the agent must ask again under a new binding.
- The table keeps six decimals (migration `20261223002100`), the old column two. Costs below one cent add up only with
  `CONNECTOR_SPEND_TABLE` on; with it off a reported cost below 0.005 USD is still rounded to 0 and never reaches the cap. The way
  back copies the total rounded to whole cents.
