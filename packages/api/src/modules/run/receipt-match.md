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
revision to decide whether `match` is current. The stream sends a replacement
frame when the body changed at an unchanged revision, so an open stream shows
the finished match before it ends.

## `receiptUsage.causes` (`run-receipt-causes.v1`)

A block of its own beside `match`, so the fields and the four statuses above
stay as older clients know them. `null` unless the run was compared (`matched`
or `differs`) and its ledger rows could be read. It answers two questions.

**Is the gap a recording error?** A paid tool (`tool.spend`) and a call without
a known price (`model.cost.unknown`) have their own ledger row with their step.
A call on the tenant's own endpoint (`model.endpoint.call`) always records cost
0: it explains no gap, but a run with one is never `none` or `expected`.

| Field | Meaning |
|---|---|
| `status` | `none` (nothing to explain), `expected` (all of it is paid tools or unpriced calls), `unexplained` (some of it stands on no row: a recording gap), `unknown` (it cannot be told apart; also when an unpriced call left no recorded cost at all, or answered without its usage, so nothing says what it cost) |
| `toolMicroUsd` | paid tools, at their proven amount |
| `unpricedMicroUsd` | the recorded estimate of calls without a price, as far as one was recorded (beside `unexplained` it can be `0` although such a call was made); `null` when not known per model |
| `unexplainedMicroUsd` | what no row explains, summed per step, never netted between steps. One lost step write also stands on the run as cost on no step: one amount, not two |

**Does each model match?** `run_model_costs` is a second record of what each
unit (a step, or the manager with `step_id` NULL) paid per model. The agent loop
reports each paid turn (`onPaid`) to `pipeline/model-cost.ts`; the spend holds
do not feed it, so the two sides are independent. A write lands only under the
worker's own RUNNING claim, carries the whole amount and only raises a row, so a
repeated write changes nothing and a resumed leg continues on it. Written only
while `RUN_RECEIPT_USAGE` is on.

| Field | Meaning |
|---|---|
| `modelStatus` | `matched`, `differs` (also when run cost stands on no step, or the steps record more than the run), or `unknown` (some cost was recorded without its model: a run from before the record, or all of a unit's rows lost; also a call that no model's figure shows). A partly lost row reads as `differs`. `unknown` is never shown as matched |
| `agents[].models[]` | per model: `settledMicroUsd`, and `recordedMicroUsd`, `outsideMicroUsd`, `shortMicroUsd` (`null` when not known) |
| `agents[].otherMicroUsd` | recorded cost on no model: paid tools |
| `manager` | two figures: `ownMicroUsd` (the manager's own calls; `null` when not known) and `runLevelMicroUsd` (run cost its workers do not record). They differ when a worker's cost was lost on its row |

A gap that equal totals hide (one model's cost lost, another model's cost
without a hold) is therefore visible, and coverage counts it as outside.

## Not covered (remaining)

- Run cost on no step that equals, to the micro, a step's shortfall whose model
  rows prove its receipts is read as that step's lost row write. An unrelated
  run-level cost of exactly that amount would be hidden in coverage (`match`
  and `causes` still show the gap).
- A step rerun while `RUN_BUDGET_SOURCE` and `PROVIDER_SPEND_CAP` are off adds its cost to the step but not
  to the run (`addRerunCost`): `causes` says `unexplained`. The gap is real. The
  same is left when that write fails or is skipped with the switch on. If other
  run-only cost of the same amount stands beside it, the two cancel out in the
  run's one total: every block then reads as if nothing were there.
- A paid tool whose proven charge is below its reservation leaves the
  reservation on the step, so the difference reads as `unexplained`. Paid tools
  are refused while `PROVIDER_SPEND_CAP` is on, and holds exist only while it is
  on, so this needs the switch to change inside one run.
- One model paid both under a hold and without one in the same step, with no
  ledger row for the second call, still hides a lost write of the same amount.
- Runs from before the record, and runs made while the switch was off, are
  compared per step only (`modelStatus: "unknown"`).
- Cost recorded without a hold and with sub-micro precision can round
  differently per step and per run (±1 micro).
- Manager rows are recognised with the pipeline's current type and manager
  agent, not the values at run time; changing them after a run can turn a
  matched finished run into `differs`.
- Work sessions: no per-session match (EK1-04 owns session totals).
- The desktop shows `match` (#731 view) but not `causes` yet; the CLI and the phone show both.
- No provider-side readback: this compares our receipts with our own
  recorded cost, not with the provider's bill (founder test with a real key).
