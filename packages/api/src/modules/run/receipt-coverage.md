# Receipt coverage (MAL-03, BRA-392)

Run receipts (`run-receipts.v1`, #657 to #731) list only provider calls that
went through a spend hold. Since MAL-01 #741 every priced tenant-key call on a
governed loop does, but other spend can still sit outside them. This note
records what the receipt views now say about that gap. Behind
`RUN_RECEIPT_USAGE` (OFF). Synthetic data only.

## Run: `receiptUsage.coverage` (`run-receipt-coverage.v1`)

Added to the existing snapshot (detail and the `run-receipts` stream frame),
read in the same repeatable-read transaction as the holds.

| Field | Meaning |
|---|---|
| `heldCalls`, `pending` | holds on the run; pending = open, never an amount |
| `unpricedCalls` | tenant-key calls with no known price that were answered, or failed and may have been charged (`model.cost.unknown`, MAL-01). Counted as calls, never as cost |
| `unpricedTokens` | their reported tokens; `null` if any call's usage was incomplete |
| `toolCharges` | paid-tool reservations on the run |
| `outsideMicroUsd` | recorded run/step cost beyond settled receipts, or paid-tool spend, whichever is higher (MAL-01 outside-ledger rule), and never less than the gap found step by step and model by model (`receipt-match.md`, `causes`). `null` until the run is finished (COMPLETED, FAILED, CANCELLED), no step is still RUNNING (a stop leaves in-flight turns that can record cost later) and every hold is closed: an open hold may have a fail-expensive estimate inside the run cost, and a live run can record cost without a new receipt revision |
| `covered` | true only for a finished run with nothing outside: no open hold, no unpriced call, no tool charge, outside = 0 |

`null` coverage means it could not be read (read cap, malformed ledger); the
receipts are still shown. A settled amount that never reached the recorded cost
no longer hides an equal cost outside holds: the gaps are taken per step and,
where `run_model_costs` has rows, per model, and never netted. One exception:
run cost on no step, beside a step that records less than its receipts, can be
that step's own lost row write (the run total is written apart from it). It is
read so only when the step's own `run_model_costs` rows equal its receipts and
the amounts are the same; then nothing is outside, `match` still shows `differs`
and `causes` counts it as unexplained. Without that proof `outsideMicroUsd` is
`null` (not known), so the run is not covered. When more than the whole
shortfall is left on the run, the rest is shown: at least that much is outside.
Cost on no model beside a model short of its receipts can be that model's own
lost `run_model_costs` write: only what is beyond it is shown as outside, and
`null` when nothing is.

`covered` says that no cost is known outside the receipts. It does not say that
the recorded cost is complete: a receipt whose cost reached neither the step nor
the run is covered, and `match` says `differs`.

A run whose agent was deleted later is still compared by step, so its coverage
stays (`match` is then `conflict` and `causes` is `null`). Coverage is `null`
outside / not covered when a receipt's step is gone, when the run has more than
1000 steps, and when a deleted manager's own calls can no longer be told from
other run-level cost.

Retries: a retried step's earlier holds stay on the run. Only settled holds
are summed; open ones are `pending`; cancelled ones are proven no-charge. An
unpriced call that answered twice was used twice and is counted twice (one
ledger row per answered turn).

The snapshot revision is unchanged (mobile and desktop check its formula).
The streamed `run-receipts` frame is sent when that revision rises, and again
when the body changed at an unchanged revision, so an open stream shows the
finished coverage before it ends. An older revision never replaces a newer one.

## Session: `workSessionUsage.coverage` (`work-session-coverage.v1`)

The v1 session fields are unchanged (`complete: false`, `status: "unknown"`,
`totalMicroUsd: null`): membership itself is not proven complete, so there is
still no session total. The added block covers the listed member runs only,
and its names say so: `listedRuns`, `listedSettledMicroUsd` (sum of settled
receipts of those runs), the summed counters above, `outsideMicroUsd` (`null`
if any run's is), and `listedRunsCovered` (membership closed and every listed
run covered). It is `null` when any listed run's coverage is unreadable or
there are more than 50 listed runs; the rest of the view is unaffected.

The session stream now replaces the frame when its body changes at an
unchanged membership revision (reads are serialized), so a late settlement or
new coverage reaches an open stream.

## Not covered (remaining)

- Ollama and LM Studio calls leave no record: they cost nothing.
- A CUSTOM endpoint may be a paid service at a price we do not know. While this
  view is ON, each turn of a governed run loop writes one `model.endpoint.call`
  row (no amount, no tokens) before it is sent; a row that cannot be written
  means no send. It is counted in `unpricedCalls`, so the run is not `covered`
  and a session total stays `not-covered`. Budgets do not read it (own
  endpoints are exempt). Calls outside the run loop (for example run
  explanation, compare, handoff summaries) are still not recorded.
- Runs with no hold at all keep the `unknown` snapshot (unchanged #731 rule).
- The desktop, the CLI and the phone show coverage; a client that does not know the block ignores it.
- A trusted provider-side readback (usage from the provider's own billing) is
  not used; coverage compares our receipts with our own recorded cost.
