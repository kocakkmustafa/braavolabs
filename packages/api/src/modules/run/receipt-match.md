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
| `status` | `pending` (run not finished, a step still RUNNING or a hold open: nothing compared), `matched`, `differs`, `conflict` (a settled receipt's step is gone or now names another agent: not attributable) |
| `settledMicroUsd` | sum of settled receipts (same as `settled.totalMicroUsd`) |
| `runRecordedMicroUsd` | the run's recorded cost; `null` unless compared |
| `unassignedMicroUsd` | recorded cost on no agent: run cost beyond its steps (when no single manager row owns it), plus cost on steps with no agent. Negative when the steps record more than the run |
| `agents[]` | per agent (sorted by id): `settledMicroUsd`, `recordedMicroUsd`, `outsideMicroUsd` (recorded beyond receipts, summed per step), `shortMicroUsd` (receipts beyond recorded, summed per step), `matched` |

`matched` for the run means every agent matched and nothing is unassigned.
Per-step differences are summed, never netted: an agent with a shortfall on
one step and an excess on another shows both.

Hierarchical runs: the manager's own calls are recorded on the run only, not
on its `manager:dispatch` row (`pipeline/manager-close.ts`). Run cost beyond
the steps is therefore given to that row when there is exactly one; otherwise
it stays unassigned.

`null` means it could not be read (a malformed recorded cost, more than 1000
steps); the receipts and coverage are still shown.

## Not covered (remaining)

- Models: the recorded cost carries no model, so the model split stays
  receipt-only (each call's model is fixed at admission). There is no second
  per-model record to match against.
- Expected `outside` (not an error): paid tools, unpriced tenant-key calls
  and other recorded cost that never went through a hold show up as outside
  on their step. Coverage (`receipt-coverage.md`) explains them.
- Same stream staleness as coverage: an open stream sends a frame only when
  the receipt revision rises, so it rarely shows the finished match; the run
  detail read is fresh.
- Work sessions: no per-session match (EK1-04 owns session totals).
- Clients (mobile, desktop, CLI) do not display the block yet.
- No provider-side readback: this compares our receipts with our own
  recorded cost, not with the provider's bill (founder test with a real key).
