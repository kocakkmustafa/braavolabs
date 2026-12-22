# Run budget source (ENT-06 b, BRA-489)

Flag: `RUN_BUDGET_SOURCE` (default OFF). With it off nothing here is read or written: `runs.budget_usd` stays NULL and every paid
tool call is refused with "no budget is defined for this run", on every origin.

## Rule

`admitRunBudget` runs inside the transaction that inserts the run and returns the value for `runs.budget_usd`:

- **Source**: the project (pipeline) monthly limit, or the agents' monthly limits when every agent the steps can reach has one. Both
  are read only through their audited setters (`scope-limits.ts`). No source = no budget = paid calls stay refused.
- **Agents** are matched with the executor's own order. Its agent list has no order, so all matches of the deciding tier count.
- **Narrowing**: tenant and company monthly limits, and the job budget's `maxUsd`. They are never a source on their own.
- **Room** of a limit = limit − money used this UTC month. Per run: the largest of run cost, step costs and settled holds (they
  describe the same calls), plus open holds, plus recorded paid tools. A live run counts at least its whole budget. Usage the
  customer's own executors reported (`usage_reports`) is added.
- **Refusals** (the transaction rolls back, nothing is written): `409 RUN_BUDGET_UNREADABLE` when a limit, a cost or the spend record
  cannot be read or is cut off; `402 SPEND_STOPPED` with the scope when no room is left. A limit of 0 means paid calls are off.
- **Concurrency**: admissions of a tenant are serialized on its `spend_fences` row, the lock the spend store takes.
- **Record**: a `run.budget` activity row (budget, agents, rooms) in the same transaction.

Hierarchical pipelines get no budget: paid tools do not run in hierarchical loops.

## Where it is called

- `POST /jobs/start` (`jobs/start.ts`). The pipeline is new, so only agent limits can be the source.

## Known gaps

1. `POST /pipelines/:id/run` does not call it yet (file held by EKP-08 c), so a project limit is not a source in production code yet.
   The call must run in `tenantTx(create)` with the quota claim inside the same transaction, so a refusal returns the quota.
2. Scheduled runs (`runner.ts`) and webhook runs get no budget on purpose: unattended work never unlocks paid tools.
3. Paid tools of a run count in full for each of its agents, and may also be inside the run cost: the safe side, a run can be refused
   early, never late.
4. A finished run releases its unused budget. If it is rerun or resumed later it keeps its old budget, so the month can go over by
   what was released. Steps edited after admission can bring in an agent whose limit was not checked.
5. A run without `maxUsd` takes the whole room, so a second run is refused until the first one ends. Paused runs hold theirs.
6. An admission reads at most 10,000 runs and as many spend rows; above that it refuses.
7. The flag is not passed to the containers by `ENV/compose.prod.yaml` yet.
