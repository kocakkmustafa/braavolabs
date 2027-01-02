# Work-session totals (EK1-04, BRA-393)

`workSessionUsage.totals` (`work-session-totals.v1`) is the first session
total. It is added next to the MAL-03 `coverage` block; the v1 fields
(`complete: false`, `status: "unknown"`, `totalMicroUsd: null`) and the
membership revision are unchanged, so older clients read exactly what they
read before. Behind the existing `WORK_SESSIONS` and `RUN_RECEIPT_USAGE`
flags (OFF). Synthetic data only.

## When there is a total

Only when nothing sits outside it at this snapshot, read in the same
repeatable-read transaction as the membership and coverage:

1. the session is closed (no run can join it any more);
2. MAL-03 coverage was read for every listed run and every run is covered:
   finished, no RUNNING step, no open hold, no unpriced call, no paid tool,
   no recorded run/step cost beyond its settled receipts;
3. every settled hold of the session has exactly one `model.spend` posting
   (system actor, same run, same step, same amount) in the #731 ledger, and
   no posting points at a call the session does not have;
4. each member run's recorded cost (run total or step sum, whichever is
   higher, as in coverage) equals its settled receipts exactly; a lower one
   is a recording gap (the runner documents run totals that lag after a
   takeover or step rerun): `unknown` / `not-covered`;
5. no call was closed by the worst-case sweep (`model.hold.settled-worst-case`,
   no receipt within the grace period): that is a budget-safe estimate, so the
   result is `unknown` with `reason: "estimated"`.

The summed amount is also checked against the coverage sum; both come from
the same snapshot, so this is a consistency check, not independent evidence.

Then `status: "matched"`, `final`, `totalMicroUsd` (string, micro USD), `calls`
(answered calls) and `tokens` (`inputTokens`, `outputTokens`) when every
answered call has exactly one consistent `model.receipt.tokens` row; else
`tokens: null` with the total kept.

`final` is true only when every member run is COMPLETED or CANCELLED and no
step can be run again: one that is FAILED or ROLLED_BACK, in a run that was
not cancelled, without a newer COMPLETED attempt of it. Otherwise a run retry or step rerun can add
calls later: the total is then correct for this snapshot and the next read
(or the open stream, which replaces the frame on a changed body) shows the
change.

Otherwise `status: "unknown"` with `reason`: `open` (session not closed),
`not-covered` (a run is live, a hold is open, or something sits outside
receipts), `estimated` (see 5), `unreadable` (coverage or ledger over a read cap or malformed).
Conflicting evidence is `status: "mismatch"`. Neither ever carries an amount.

## Why nothing is counted twice

- A provider call's id is fixed per run, step and turn attempt
  (`attemptId`): a redelivered or retried send of the same attempt reuses the
  hold (primary key tenant + callId) and cannot add a second call. A retry
  that really answered again is a new attempt and a new, real call.
- Only settled holds are summed. A late result is counted when it settles,
  never before (an open hold keeps the session `not-covered`). A cancelled
  hold is proven no-charge and adds nothing.
- The ledger writes one posting per settlement, so a second `model.spend` for
  a call is a mismatch (same rule as the run view). A repeated, misplaced or
  malformed token row drops `tokens` to null and keeps the total; token rows
  on a no-charge call or an unknown call are a mismatch.
- A call id appearing twice among the session's holds is a mismatch.

## Not covered (remaining)

- Inherited from MAL-03 coverage: a late cost written to a step that no
  longer reads RUNNING is invisible until the run cost changes; when it does,
  the run-cost equality rule above turns the total into `not-covered`.
- Conversation calls outside runs (mobile and desktop chat) are not part of a
  session total: they are recorded per conversation (`conversation_calls`,
  research/conversation-usage.md). A run's own job chat (`/runs/:id/chat`)
  replies are agent turns of that run and are inside its receipts and this total.
- A settled amount never written to the run or step cost, offset by an equal
  unheld cost, no longer matches when the two are on different steps or
  different models. On the same step and model, or on a run from before
  `run_model_costs`, it can still match (`receipt-match.md`).
- Clients (mobile, desktop, CLI) do not display `totals` yet.
- Ollama and LM Studio calls leave no record and cost nothing. A run that used
  the tenant's own CUSTOM endpoint in its agent loop is `not-covered`
  (receipt-coverage.md, which names the calls not recorded).
- No provider-side readback: the total is our settled receipts, matched with
  our own ledger, not the provider's billing.
