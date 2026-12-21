# Conversation calls (EK1-04 b, BRA-393)

The work-session totals of #773 (`run/session-totals.md`) cover runs. Chat on
mobile and desktop (`POST /research/cascade`, `POST /research/cascade/selected`)
runs outside any run, so it had no call record. Schema batch 1 (#777,
migration `20261221000400_conversation_calls`) added `conversations` and
`conversation_calls`; this wires chat to them. Behind the existing
`WORK_SESSIONS` and `RUN_RECEIPT_USAGE` flags (both OFF): while either is OFF
the conversation routes answer 404 and a `conversationId` on a cascade request
is ignored, so nothing changes. Synthetic providers only in tests.

## Contract

- `POST /research/conversations` (body `{}`) opens a conversation owned by the
  caller: `201 {id}`. The id is server-issued; the client only echoes it.
  60 per hour per user.
- `POST /research/cascade` and `/cascade/selected` take an optional
  `conversationId`. The conversation must be the caller's and open, else 404 /
  409 before any provider call. Without it, nothing is recorded (older clients).
- `POST /research/conversations/:id/close` closes it once at database time;
  repeating it answers the same. No call can open on a closed conversation
  (the insert trigger share-locks the conversation, so a concurrent close
  serializes with it).
- `GET /research/conversations/:id/usage` → `conversation-usage.v1`:
  - `status: "matched"`, `final: true`, `totalMicroUsd` (string, micro USD),
    `calls` (settled), `cancelled`, `tokens` (`inputTokens`, `outputTokens`,
    strings) only when the conversation is closed and no call is open. `tokens`
    is null when any settled call has no tokens; the amount is kept.
  - else `status: "unknown"` with `reason`: `open` (conversation not closed),
    `call-open` (`openCalls` > 0), `unreadable` (over 1000 calls or a malformed
    row). Never an amount.
  - Owner and tenant only; anyone else gets 404.

## One row per provider attempt, counted once

- The cascade runner writes the row (`state: open`, `call_id` = `cv_<uuid>`,
  requested provider and model) before each provider attempt, escalations
  included. If the row cannot be written, the request fails before the send.
- After the answer the row is settled once, priced by `settledMicros` (the same
  base list price the governed path uses for settled receipts) from the
  provider-reported tokens of the model that actually served. It is settled
  before any later check can fail the request, since the provider has already
  charged.
- A repeated or late settlement matches no open row and changes nothing
  (`WHERE state = 'open'`; the table trigger also forbids reopen and edits
  after close). A late answer that settles after the conversation closed is
  counted once; the total waits for it (`call-open`).
- A transport retry inside one attempt is the same call. A client retry of the
  whole request is a new provider call and a new row: it really was charged.
- A failed send is cancelled only when the spend gate refused it before the
  send (`SpendBlocked`, proven no charge). Any other failure may have reached
  the provider, so the row stays open and the total stays unknown, never zero.
- An unknown price leaves the row open for the same reason. Settlement errors
  are logged and never fail the response (a failure there would invite a
  client retry, a second real call).
- Local endpoints (Ollama, LM Studio, custom) leave no record, as in the run
  totals.

## Not covered (remaining)

- No #731 ledger posting: chat calls are ungoverned (no run, no hold), so the
  conversation total is the call table itself, not matched against a second
  record. Run-less holds (MAL-01 request 2) would add that; not this item.
- A row left open (unknown price, or a failure after the send) keeps the
  conversation `call-open` until an operator closes it; there is no sweep.
- Clients (mobile, desktop, CLI) do not open conversations or show the usage yet.
- No provider-side readback: amounts are our list price over reported tokens
  (founder test with a real key).
- Research and compare sessions (`/research`, `/research/compare`) are not
  conversation calls and are not recorded here.
