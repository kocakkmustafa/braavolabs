# Work-session totals (EK1-04, BRA-393)

`workSessionUsage.totals` (`work-session-totals.v1`) is the first session
total. It is added next to the MAL-03 `coverage` block; the v1 fields
(`complete: false`, `status: "unknown"`, `totalMicroUsd: null`) and the
membership revision are unchanged, so older clients read exactly what they
read before. Behind the existing `WORK_SESSIONS` and `RUN_RECEIPT_USAGE`
flags (OFF). Synthetic data only.

## When there is a total

Only when nothing can still change or sit outside it, read in the same
repeatable-read transaction as the membership and coverage:

1. the session is closed (no run can join it any more);
2. MAL-03 coverage was read for every listed run and every run is covered:
   finished, no RUNNING step, no open hold, no unpriced call, no paid tool,
   no recorded run/step cost beyond its settled receipts;
3. every settled hold of the session has exactly one `model.spend` posting
   (system actor, same run, same step, same amount) in the #731 ledger, and
   no posting points at a call the session does not have;
4. the summed amount equals the coverage sum read from the same holds.

Then `status: "matched"`, `totalMicroUsd` (string, micro USD), `calls`
(answered calls) and `tokens` (`inputTokens`, `outputTokens`) when every
answered call has exactly one consistent `model.receipt.tokens` row; else
`tokens: null` with the total kept.

Otherwise `status: "unknown"` with `reason`: `open` (session not closed),
`not-covered` (a run is live, a hold is open, or something sits outside
receipts), `unreadable` (coverage or ledger over a read cap or malformed).
Conflicting evidence is `status: "mismatch"`. Neither ever carries an amount.

## Why nothing is counted twice

- A provider call's id is fixed per run, step and turn attempt
  (`attemptId`): a redelivered or retried send of the same attempt reuses the
  hold (primary key tenant + callId) and cannot add a second call. A retry
  that really answered again is a new attempt and a new, real call.
- Only settled holds are summed. A late result is counted when it settles,
  never before (an open hold keeps the session `not-covered`). A cancelled
  hold is proven no-charge and adds nothing.
- The ledger writes one posting per settlement. A repeated identical posting
  or token row is still counted once; a conflicting repeat is a mismatch.
- A call id appearing twice among the session's holds is a mismatch.

## Not covered (remaining)

- Conversation calls outside runs: the mobile and desktop chat (POST
  `/research/cascade`) has no conversation identity and writes no per-call
  record, so there is nothing to match. A run-less call ledger needs a schema
  change (requested in the coordinator notes, `EK1-04-schema-request.md`).
  A run's own job chat (`/runs/:id/chat`) replies are agent turns of that run
  and are inside its receipts and this total.
- Clients (mobile, desktop, CLI) do not display `totals` yet.
- Local-model calls leave no record by policy and are not part of any total.
- No provider-side readback: the total is our settled receipts, matched with
  our own ledger, not the provider's billing.
