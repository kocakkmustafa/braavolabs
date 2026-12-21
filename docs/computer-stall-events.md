# Computer stall events (BRA-456 BIL-01 p)

OFF. Requires `COMPUTER_STALL_EVENTS=true` on top of the executor contract
(`WORK_SESSIONS`, `RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS`,
`EXECUTOR_CONTRACT`, see `packages/api/src/modules/run/executor-contract.md`).
Synthetic tests only; no device, live or usability evidence.

This is the server side of the desktop stuck-state alert (desktop #203,
`src/computer-pane.ts`, `computer.stall.*`). The desktop alone can only see its
own local handover and driver. The platform also sees what happened to the
**executor assignment and its dispatched effect**, so it can tell any session
of the same owner (the desktop that holds the assignment, another desktop
window, the paired phone) that a computer turn is stuck.

Implementation: `packages/api/src/modules/run/executor-stall.ts`, route in
`executor.router.ts`. Read only, no new table: every stall is derived from
`execution_assignments`, `execution_effects` and `executor_credentials`.

## Request

`GET /api/v1/executor/v1/stalls[?computerId=<lowercase uuid>]`

- `Authorization: Bearer <owner access token>`. Tenant and user come only from
  the token; there is no tenant, user or run parameter.
- `404` while the flag (or the executor contract) is off, before
  authentication of anything else is revealed.
- `409 {"error":"refused"}` for any other query parameter, a repeated
  `computerId`, or a malformed or uppercase id.
- `Cache-Control: private, no-store`. Shares the executor rate limit (600 per
  minute per user, all of that user's computers and sessions together).
- `computerId` narrows the answer to one of the owner's computers (the
  desktop's own enrolled computer). Someone else's computer id simply returns
  no stalls.

## Answer

```json
{
  "observedAt": "2026-12-21T12:00:00.000Z",
  "pollMs": 5000,
  "stalls": [
    {
      "id": "3f0c…(32 hex)",
      "kind": "return_unsettled",
      "desktopKind": "return",
      "since": "2026-12-21T11:59:30.000Z",
      "runId": "…", "stepId": "…", "attempt": "2026-12-21T11:58:00.000Z",
      "assignmentId": "…uuid", "computerId": "…uuid",
      "effectId": "…uuid or null", "effectHash": "…64 hex or null"
    }
  ]
}
```

`observedAt` is the database clock at the read. At most 32 effect stalls and
32 waiting stalls are returned, newest first.

## Kinds

Each unsettled effect (dispatched, no settlement and not abandoned) of the
owner is classified, first match wins:

| `kind` | `desktopKind` | Server fact | `since` |
|---|---|---|---|
| `takeover_unsettled` | `take` | the computer's credential was revoked (the owner took the computer away) while the effect was unknown | revocation time |
| `return_unsettled` | `return` | the assignment ended (the computer sent `end`, handing the attempt back) without a settlement | effect dispatch time |
| `computer_silent` | `driver` | the assignment is not ended but its 15 s lease lapsed (no heartbeat) | lease end |
| `turn_overdue` | `agent` | the computer still heartbeats, but the effect is unsettled 60 s after dispatch (a supervised turn never lives longer than 60 s from capture) | dispatch + 60 s |

An effect dispatched less than 60 s ago on a heartbeating computer is not a
stall. Settled (`succeeded` or `failed`) and owner-abandoned effects are never
stalls.

An unknown effect blocks its step (executor contract, "One effect per step"),
so effect stalls stay reported whatever the step's state, until the effect is
settled or the owner abandons it.

Waiting stall (no effect yet): an acknowledged assignment (sequence > 0) that
is not ended, whose lease lapsed, of the step's current running attempt in a
running run of this owner, reports `computer_silent` with `effectId: null`
(the server waits on a computer that went quiet before dispatch). A
superseded attempt, a failed step or a finished run is not a stall.

## Client duties (desktop, phone)

1. Poll about every `pollMs` while a computer session is open (the 15 s lease
   is the finest server signal; faster polling learns nothing).
2. Raise the alert when an `id` appears; clear it when that `id` is gone.
   `id` is stable for the same owner, kind, assignment and effect, so repeated
   polls never raise twice; a change of kind (for example `computer_silent`,
   then `return_unsettled`) is a new `id`.
3. Map `desktopKind` to the existing pane copy (`computer.stall.take`,
   `.return`, `.agent`, `.driver`) or to server-specific copy. The desktop's
   own local timers stay the primary signal for its own handover; the server
   event adds what the desktop cannot see (its own assignment handed back
   unsettled, a revoked computer, another computer of the owner).
4. A stall is information, never authority: it does not retry, settle or
   abandon anything. The owner's way out of an unsettled effect is the existing
   `POST /effects/:effectId/abandon` with the `effectHash` from the event
   (allowed only once the computer can no longer report it live), or waiting
   for the computer's settlement. Never execute the effect again because of a
   stall.
5. A network error or `404` means "no information", never "no stall": keep the
   local alert logic running.

## Boundaries and open

- Pull only. No push, notification, SSE or relay delivery; a phone push for a
  stall needs the paired delivery outbox and is a separate item.
- Owner only. Shared or delegated viewers of a run do not see its stalls.
- Desktop-local handover (the pane's 10 s `take`/`return` timers) has no
  server record, so the server cannot report a local handover that never
  reached the executor contract.
- `return_unsettled` cannot tell an explicit `end` apart from other causes of
  an ended assignment without a settlement (today only `end` and revocation
  end an assignment unsettled; revocation is reported as takeover).
- `supervise` (`superviseComputerLoop`) has no production caller yet; its
  `unconfirmed` outcome is not persisted, so a stalled supervised click that
  never reached an executor effect is not visible here.
- Clock: `since` and the lease use the database clock; `observedAt` is from
  the same read.
- No device, live or usability evidence (no desktop consumer is wired yet).
