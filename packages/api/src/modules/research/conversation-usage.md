# Conversation calls (EK1-04 b, BRA-393)

The work-session totals of #773 (`run/session-totals.md`) cover runs. Chat on
mobile and desktop (`POST /research/cascade`, `POST /research/cascade/selected`)
runs outside any run, so it had no call record. Schema batch 1 (#777,
migration `20261221000400_conversation_calls`) added `conversations` and
`conversation_calls`; this wires chat to them. Behind the existing
`WORK_SESSIONS` and `RUN_RECEIPT_USAGE` flags (both OFF): while either is OFF
the conversation routes answer 404 and a `conversationId` on a cascade request
is not part of the request schemas (the legacy body drops it, the strict
selected body rejects it, both exactly as before), so nothing changes. Synthetic providers only in tests.

## Contract

- `POST /research/conversations` (body `{}`) opens a conversation owned by the
  caller: `201 {id}`. The id is server-issued; the client only echoes it.
  60 per hour per user, at most 50 concurrently open conversations per user
  (409) and 200 opened per rolling 24 hours (429); both approximate under
  concurrent opens. The rate limiter fails open without Redis; the two counts do not. Open and close are written to
  `activity_log` (`conversation.open`, `conversation.close`).
- `POST /research/cascade` and `/cascade/selected` take an optional
  `conversationId` (only while the flags are ON; OFF, both bodies parse exactly
  as before). The conversation must be the caller's and open, else 404 /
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
    row, or a call whose hold in `spend_session_holds` is in another state or
    has another amount). Never an amount.
  - Owner and tenant only; anyone else gets 404.

## One row per provider attempt, counted once

- The cascade runner writes the row (`state: open`, `call_id` = `cv_<uuid>`,
  requested provider and model) before each provider attempt, escalations
  included. If the row cannot be written, the request fails before the send.
- After the answer the row is settled once, priced by `settledMicros` (the same
  base list price the governed path uses for settled receipts) from the
  provider-reported tokens of the model the attempt ran (`aiConfigOverride`
  pins it; there is no failover on this path). Zero input or output tokens
  means the provider reported no (or partial) usage (the client fills 0): the
  row stays open, never a free call. So does a call whose cache counts
  contradict its input; consistent ones are priced as `spend-policy.md` says. Gemini rows always stay open: thinking
  tokens are billed as output but not reported by the transport, so an amount
  would be low. It is settled
  before any later check can fail the request, since the provider has already
  charged.
- A repeated or late settlement matches no open row and changes nothing
  (`WHERE state = 'open'`; the table trigger also forbids reopen and edits
  after close). A late answer that settles after the conversation closed is
  counted once; the total waits for it (`call-open`).
- A transport retry inside one attempt is the same call. A client retry of the
  whole request is a new provider call and a new row: it really was charged.
- A failed send is cancelled only when the spend gate refused it before the
  send (`SpendBlocked`, or a global Stop with nothing sent before it; proven no charge). Any other failure may have reached
  the provider, so the row stays open and the total stays unknown, never zero.
- An unknown price leaves the row open for the same reason. Settlement errors
  are logged and never fail the response (a failure there would invite a
  client retry, a second real call).
- Ollama and LM Studio run on the tenant's own machine and leave no record.
- A CUSTOM endpoint can be a paid remote API at a price we do not know: its
  call is recorded and stays open, whatever the model is called, so the total of
  that conversation stays unknown, never an amount without it.

## Idle conversations

A client that never closes leaves a row that counts against the 50-open cap. An
hourly sweep (`conversation-sweep.ts`, only while both flags are ON) closes an
open conversation that was opened, and last asked a model, more than 7 days
ago, and writes `conversation.close` with actor `system`. It never writes a
call: a call left open keeps the total unknown. A client that still holds such
an id gets the normal 409 before any provider call and opens a new one.

## Not covered (remaining)

- The second record of a chat call is its hold (`spend-cap/session-holds.md`),
  written only with `PROVIDER_SPEND_CAP=true`. Without it the total is the call
  table itself.
- A call that closed its hold at the maximum (lost answer, Gemini) counts against
  the budgets, but its row here stays open: the total stays unknown.
- A row left open (unknown price, missing usage, or a failure that is not a
  proven pre-send refusal, e.g. a team-policy denial or an unsupported effort,
  which may also come on a transport retry after a send) keeps the conversation
  `call-open` until an operator closes it; the sweep closes conversations,
  never calls.
- With the spend cap OFF one attempt can be several wire requests (transport
  retries on 429/5xx); only the answered request's tokens are settled. Failed
  requests are normally not billed; with the cap ON there is exactly one.
- The total covers only requests that carried the `conversationId`; it is a
  conversation record, not a cap or billing source.
- The CLI does not open conversations (mobile and desktop do, behind their
  own flags, both OFF).
- No provider-side readback: amounts are our list price over reported tokens
  (founder test with a real key).
- Research and compare sessions (`/research`, `/research/compare`) are not
  conversation calls and are not recorded here; under the cap their holds are.
