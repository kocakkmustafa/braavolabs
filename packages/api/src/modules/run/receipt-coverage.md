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
| `unpricedCalls` | answered tenant-key calls with no known price (`model.cost.unknown`, MAL-01). Counted as calls, never as cost |
| `unpricedTokens` | their reported tokens; `null` if any call's usage was incomplete |
| `toolCharges` | paid-tool reservations on the run |
| `outsideMicroUsd` | recorded run/step cost beyond settled receipts, or paid-tool spend, whichever is higher (MAL-01 outside-ledger rule). `null` until the run is finished (COMPLETED, FAILED, CANCELLED), no step is still RUNNING (a stop leaves in-flight turns that can record cost later) and every hold is closed: an open hold may have a fail-expensive estimate inside the run cost, and a live run can record cost without a new receipt revision |
| `covered` | true only for a finished run with nothing outside: no open hold, no unpriced call, no tool charge, outside = 0 |

`null` coverage means it could not be read (read cap, malformed ledger); the
receipts are still shown. Totals only: a settled amount that never reached the
run cost could mask an equal cost outside holds; per-call matching of run cost
is not possible from the stored rows.

Retries: a retried step's earlier holds stay on the run. Only settled holds
are summed; open ones are `pending`; cancelled ones are proven no-charge. An
unpriced call that answered twice was used twice and is counted twice (one
ledger row per answered turn).

The snapshot revision is unchanged (mobile and desktop check its formula).
The streamed `run-receipts` frame is sent only when that revision rises, so
an open stream usually keeps the coverage of a live run (`null` / `false`) and
rarely shows the finished coverage; the run detail read is always fresh and
is the place to read it. The counters (`unpricedCalls`, `toolCharges`) in an open stream can also lag for the same reason. Because outside and covered are reported only for a
finished run with no running step, a stale frame can show `null` / `false`
but not a false `covered: true` (except a late cost on a step that no longer
reads RUNNING, which totals-only matching cannot see).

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
- Clients (mobile, desktop, CLI) do not display the coverage block yet; their
  v1 parsers ignore the extra key (revision formula unchanged).
- A trusted provider-side readback (usage from the provider's own billing) is
  not used; coverage compares our receipts with our own recorded cost.
