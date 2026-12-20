# Receipt match (GOZ-04, BRA-394)

The run receipts (`run-receipts.v1`, #731) break settled provider cost down by
agent and model. Other views (the dashboard's per-agent cost, project and run
totals) sum the cost the run recorded on its steps (`run_steps.cost_usd`) and
on the run (`runs.cost_usd`). MAL-03 (#752) compared the two as totals only;
this block compares them step by step, so a settled amount missing on one
step can no longer hide behind an equal outside cost on another. Behind
`RUN_RECEIPT_USAGE` (OFF). Synthetic data only.

## `receiptUsage.match` (`run-receipt-match.v1`)

Added to the existing snapshot (run detail and the `run-receipts` stream
frame), read in the same repeatable-read transaction as the holds. The
snapshot revision formula is unchanged.

| Field | Meaning |
|---|---|
| `status` | `pending` (run not finished, a step still RUNNING or a hold open: nothing compared), `matched`, `differs`, `conflict` (a settled receipt's step is gone or now names another agent: not attributable; wins over `pending`) |
| `settledMicroUsd` | sum of settled receipts (`"0"` when none; `settled.totalMicroUsd` is then absent because `settled` is null) |
| `runRecordedMicroUsd` | the run's recorded cost; `null` unless compared |
| `unassignedMicroUsd` | recorded cost on no agent: run cost beyond its steps (when no manager unit owns it), plus cost on steps with no agent |
| `stepsOverRunMicroUsd` | how much more the steps record than the run (`0` normally). Kept apart from `unassignedMicroUsd` so the two never cancel out |
| `agents[]` | per agent (sorted by id): `settledMicroUsd`, `recordedMicroUsd`, `outsideMicroUsd` (recorded beyond receipts, summed per step), `shortMicroUsd` (receipts beyond recorded, summed per step), `matched` |

`matched` for the run means every agent matched, nothing is unassigned and
the steps do not record more than the run. Per-step differences are summed,
never netted: an agent with a shortfall on one step and an excess on another
shows both.

Hierarchical runs: the manager's own calls are recorded on the run only, not
on its `manager:dispatch` row (`pipeline/manager-close.ts`), and a retry opens
a new dispatch row for the same manager. The manager's dispatch rows,
recognised structurally (`isManagerDispatchRow`: HIERARCHICAL pipeline,
step index 0, the pipeline's manager agent; never by name alone), form one
unit that owns any positive run cost beyond the steps.

`null` means a recorded cost was malformed or the run has more than 1000
steps; the receipts and coverage are still shown. A database error while
reading it fails the whole snapshot to `unknown`, as for coverage (a failed
statement aborts the repeatable-read transaction).

Revision: the snapshot revision counts receipts only. `match` (like
`coverage`) can change at an unchanged revision (the run finishing, a step
leaving RUNNING, a recorded cost written). Clients must not treat a changed
`match` or `coverage` at the same revision as tampering, and must not use the
revision to decide whether `match` is current; the run detail read is.

## Not covered (remaining)

- Models: the recorded cost carries no model, so the model split stays
  receipt-only (each call's model is fixed at admission). There is no second
  per-model record to match against.
- Expected `outside` (not an error): paid tools, unpriced tenant-key calls
  and other recorded cost that never went through a hold show up as outside
  on their step, so such a run is `differs` without being wrong. Coverage
  (`receipt-coverage.md`) explains them; `status` alone does not tell them
  apart from a recording error.
- Cost recorded without a hold and with sub-micro precision can round
  differently per step and per run (±1 micro).
- The manager's own cost is one run-level number, not split per call: a
  manager cost written too low that exactly offsets a lost worker row write
  cannot be told apart (two errors cancelling; one alone shows `differs`).
- Manager rows are recognised with the pipeline's current type and manager
  agent, not the values at run time; changing them after a run can turn a
  matched finished run into `differs`.
- Same stream staleness as coverage: an open stream sends a frame only when
  the receipt revision rises, so it rarely shows the finished match; the run
  detail read is fresh.
- Work sessions: no per-session match (EK1-04 owns session totals).
- Clients (mobile, desktop, CLI) do not display the block yet.
- No provider-side readback: this compares our receipts with our own
  recorded cost, not with the provider's bill (founder test with a real key).
