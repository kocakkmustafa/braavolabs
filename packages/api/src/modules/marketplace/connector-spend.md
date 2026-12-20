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
before a run row exists, and the executor never reads the run's origin: the spend limit (`loadSpendBudget`) and every paid-call
refusal are the same for all of them (`ent-06-parity.db.test.ts` P3). A webhook run carries no task budget of its own (the webhook
body has no budget contract); company and project budgets apply as for any run.

## Known gaps

- The pinned dispatch path (`MCP_RUN_AUTHORITY`) does not pass the offered price into the connector, so a cap changed between
  offer and dispatch is not detected there (the paid reservation still holds the offered estimate).
- Plan tier, store-sandbox and provider-key run-time gates apply only to the four built-in paid tools (`paidExternalCall`).
- The webhook route writes no `run.start` activity row like the manual route does (route owned by KOD-13 at the time).
- Unpriced cost is recorded but not charged into a run budget (it was not reserved).
