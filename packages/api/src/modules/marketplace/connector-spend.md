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
  provider spend cap (but see the next section). Where the path cannot exist (`EXACT_ACTION_APPROVAL` off, or `PROVIDER_SPEND_CAP` on
  without `CAPPED_CONNECTOR_CALLS`) a priced tool is not offered at all, and the connector itself refuses a stale offer before any credential is decrypted;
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

## Under the provider spend cap (`CAPPED_CONNECTOR_CALLS`, default OFF)

The switch counts only together with `PROVIDER_SPEND_CAP`, `MCP_SPEND_PARITY` and `EXACT_ACTION_APPROVAL`; alone it changes nothing. It opens
priced connectors under the cap and nothing else: image, video, voice and research tools stay refused (`paidCallClosedByCap`, one rule for
the executor). Everything above still holds: a card for every call, the run's budget share, the call caps, the plan tier.

- **Before the call** the approved estimate must fit every limit the cap checks: account, company, project, agent, run and job
  (`lib/connector-ceiling.ts`, the spend store's own reading). The look, the use of the approval and the spend row are one transaction
  under the tenant's `spend_fences` row, the same one every model call takes, so parallel calls of any kind never use the same room.
  No card is asked for a call the limits refuse. No price, an unreadable limit or an account that is stopped: refused, approval unspent.
- **From that moment** the row (`ceiling: true`) counts for all six limits, for model calls and connector calls alike
  (`lib/uncovered-cost.ts`), also when the worker dies before any result: then the estimate stays counted. Once the step cost holds the call the
  two are the same money, so per step the larger one counts.
- **After the call** the reported cost takes the estimate's place. No report, an error of the service, a timeout or a lost connection
  keep the estimate. A bill above the estimate counts in full (`billedMicros` on the result row), also above 100 USD and beyond a limit;
  a limit it reaches gets its `budget.*` warning, and what comes next is refused. A value no bill can be never makes room and leaves an
  `mcp.cost.implausible` row: negative or no number keeps the estimate, more than 1,000,000 USD counts as that much. The cost shown on the
  run takes at most 900 USD of one call (its column ends below 10,000); the limits read the whole bill. A call refused before the service was asked (switched off meanwhile, credentials, scope, identity check, egress rules)
  is given back.
- **Month**: a call counts in the month its row was written in (UTC), and for its whole life in the run and the job. When the month turns
  between the look and the row, everything is decided once more.
- **Deleted run**: the row names company, project and agent, so it keeps counting for these and the account only.
- **A connector without a cap** is not priced and not counted here. `FREE_CONNECTOR_MARK` (next section) decides whether it runs at all.

**The cap does not bind the outside service.** It can bill more than was approved, and the limits can be exceeded by that. The approval card
in the web app says so.

Give API, worker and the issuer process (`scripts/mcp-issuer.ts`) the same value. Older processes refuse every paid call under the cap and
do not count the new rows before the step cost shows them: switch it on only after all of them run this release. Way back: switch it off;
rows already written keep counting.

## Marked as free (`FREE_CONNECTOR_MARK`, default OFF)

Nobody knows before its first bill that a connector without a cap costs money. So an administrator says it: `tenant_connectors.marked_free`.

- **The switch alone** opens `GET /marketplace/free-marks` and `PUT /marketplace/free-marks/:id` (permission `marketplace:connector-manage`) and the
  card in the web settings under Integrations. It refuses nothing, so the marks can be set first.
- **With `PROVIDER_SPEND_CAP` too** a connector without a cap runs only when it is marked and has never reported a cost (`closedWithoutMark`, one rule
  for the tool list, the call and the pinned path). Otherwise its tools are not offered, the step is told their names, and an offer made before
  is refused with `CONNECTOR_NOT_FREE` before any credential is read. A total that cannot be read counts as a cost. A cap of 0 counts as
  none: nothing can ever run under it.
- **With a cap** everything above holds unchanged; the mark is not looked at and cannot be set.
- **Setting it** names the version of the install that was seen (`accountRevision`, 409 `CONNECTOR_CHANGED` when it is another one) and is written to
  `activity_log` as `marketplace.free_mark`. It is refused with 409 `CONNECTOR_COSTS_MONEY` when there is a cap or a reported cost.
- **It ends** when the connector is connected again, when a refresh brings other tool names, and with the first cost it reports. While the switch
  is on, `_meta.costUsd` and `meta.costUsd` of an install without a cap are both read, whatever `MCP_SPEND_PARITY` says. Any report but zero counts,
  also a small one that the total rounds away and one that is no amount (a text, a negative number). `tenant_connectors.cost_reported` keeps it:
  such an install cannot be marked again, also not after it is revoked and connected anew; only a cap opens it. Removing the connector deletes
  the install with its note and its total: installed again it is a new install, starts without a mark and can be marked.
  The note and a mark of the same moment leave one state: the cost is noted first and holds the row, then the mark ends; a mark that waited for
  the row is refused with 409 `CONNECTOR_CHANGED`. `closedWithoutMark` asks for the note itself too, whatever the mark says.
- **Not covered:** the first bill of a connector marked by mistake. It is recorded (`marketplace.free_mark` with the amount, and with
  `MCP_SPEND_PARITY` also `mcp.cost.unpriced`), the install is closed, and the amount does not count against the limits. The text beside the button says so. A connector that bills without reporting it is never detected.
- Setting or ending a mark changes the install row, so MCP bindings of that install must be issued again (fails closed).

Order: switch on with the same value for API, worker and issuer process; mark the free connectors; only then `PROVIDER_SPEND_CAP`. Where the
spend cap is on already, every connector without a cap stands still from the switch until it is marked. Way back: switch it off, the marks stay.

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
  that (calls already in flight pass), and one that never reports a cost is never detected. Set a cap to govern it from the start, or
  let `FREE_CONNECTOR_MARK` ask for an administrator's word.
- The same holds for a priced one: the cap counts what the connector reports. A call without a report, or with an unknown outcome,
  counts in full in the run budget and the monthly limits, but not in the install's total.
- A reported cost above the estimate is recorded (`mcp.cost.over_estimate`) and raises the total beyond the cap; the run budget counts
  only the estimate (under `CAPPED_CONNECTOR_CALLS` the whole bill). Nothing can stop a provider from charging more than it was allowed.
- A cost whose write failed for good is kept as an `mcp.cost.unrecorded` activity row (install, amount) and the cap does not count it.
  After a lost database answer the write may have happened all the same; it is not repeated, so that nothing counts twice.
- The cost is what the result says under `_meta.costUsd` or `meta.costUsd` (US dollars). The protocol has no cost field of its own: a
  connector that reports it elsewhere counts as one that reports nothing.
- Refusals before the wire after approval (decrypt, OAuth refresh, scope, pin checks, the provider identity probe) keep the
  estimate counted and the approval spent, as for every paid tool, and are reported as "was run and failed" although nothing was sent. Under
  `CAPPED_CONNECTOR_CALLS` the estimate is given back; the approval stays spent.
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
- `CAPPED_CONNECTOR_CALLS`: when the cap was switched on in the middle of a step, that step can have model cost without a hold. Until the
  step cost holds the connector call, only the larger of the two counts for it.
