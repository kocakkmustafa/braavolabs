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
| `outsideMicroUsd` | recorded run/step cost beyond settled receipts, or paid-tool spend, whichever is higher (MAL-01 outside-ledger rule). `null` while any hold is open, because the run cost may then hold a fail-expensive estimate for that call |
| `covered` | true only when nothing above is outside: no open hold, no unpriced call, no tool charge, outside = 0 |

Retries: a retried step's earlier holds stay on the run. Only settled holds
are summed; open ones are `pending`; cancelled ones are proven no-charge. An
unpriced call that answered twice was used twice and is counted twice (one
ledger row per answered turn).

The snapshot revision now adds one per coverage ledger row (unpriced call,
tool reserve or adjust), all append-only, so a coverage change is streamed.

## Session: `workSessionUsage.coverage` (`work-session-coverage.v1`)

The v1 session fields are unchanged (`complete: false`, `status: "unknown"`,
`totalMicroUsd: null`): membership itself is not proven complete, so there is
still no session total. The added block covers the listed member runs only:
`settledMicroUsd` (sum of settled receipts), the summed counters above,
`outsideMicroUsd` (`null` if any run's is), and `covered` (membership closed
and every member run covered).

The session stream now replaces the frame when its body changes at an
unchanged membership revision (reads are serialized), so a late settlement or
new coverage reaches an open stream.

## Not covered (remaining)

- Local-model calls (OLLAMA, LM Studio, custom) leave no record by policy; they
  cost us and the customer nothing on our ledger and are not listed.
- Runs with no hold at all keep the `unknown` snapshot (unchanged #731 rule).
- Clients (mobile, desktop, CLI) do not display the coverage block yet; their
  v1 parsers ignore it.
- A trusted provider-side readback (usage from the provider's own billing) is
  not used; coverage compares our receipts with our own recorded cost.
