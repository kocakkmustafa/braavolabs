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
- `404` while the flag is off. With the executor contract off the whole
  executor router answers `404` before authentication; with the contract on
  and only this flag off, the token and the shared rate limit are checked
  first (`401` without a token), as for every other executor route.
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
  "truncated": false,
  "stalls": [
    {
      "id": "3f0c…(32 hex)",
      "kind": "return_unsettled",
      "desktopKind": "return",
      "since": "2026-12-21T11:59:30.000Z",
      "runId": "…", "stepId": "…", "attempt": "2026-12-21T11:58:00.000Z",
      "assignmentId": "…uuid", "computerId": "…uuid",
      "effectId": "…uuid or null", "effectHash": "…64 hex or null",
      "endedReason": "computer",
      "abandonable": true
    }
  ]
}
```

`observedAt` is the database clock at the read. At most 32 effect stalls and
32 waiting stalls are returned, newest first; only rows that already are
stalls count against the limit. `truncated: true` means more exist: a client
must then keep every alert it already shows (an id missing from a truncated
answer is not a clear).

`endedReason` says why the assignment ended: `computer` (the computer sent
`end`), `settled`, `revoked` (its computer or its person's access was taken
away), `lease` (the lapsed lease was ended by the server, below), `run` or
`step` (the run or step changed under it). `null` while the assignment is live
and for one that ended before the reason was recorded: say that the reason is
unknown, never guess one. The first reason stays: a computer revoked after its
own `end` is a `takeover_unsettled` with `computer`.

`abandonable` is true only for effect stalls whose effect may be abandoned
right now by an eligible owner (verified email, ADMIN or OWNER; a demoted
owner still gets `409` from abandon) (`takeover_unsettled`, `return_unsettled`: the assignment
ended or the computer was revoked). `computer_silent` and `turn_overdue` are
not abandonable while the computer's credential is live: the computer may
still settle. The owner's way out there is to wait, or to revoke the computer
(`DELETE /computers/:computerId`), after which the stall becomes
`takeover_unsettled` (new id) and is abandonable.

## Kinds

Each unsettled effect (dispatched, no settlement and not abandoned) of the
owner is classified, first match wins:

| `kind` | `desktopKind` | Server fact | `since` |
|---|---|---|---|
| `takeover_unsettled` | `take` | the computer's credential is revoked (the owner took the computer away) and the effect is unknown | revocation time (application clock) |
| `return_unsettled` | `return` | the assignment ended without a settlement: the computer sent `end`, or the run or step changed under it (cancel, pause, failure, retry, owner change; database triggers end the assignment) | effect dispatch time |
| `computer_silent` | `driver` | the assignment is not ended but its 15 s lease lapsed (no heartbeat) | lease end |
| `turn_overdue` | `agent` | the computer still heartbeats, but the effect is still unsettled when the worker's settlement wait is over (`EXECUTOR_SETTLE_WAIT_MS`, default and cap 10 min; the worker has given up by then) | dispatch + that wait |

An effect on a heartbeating computer inside the settlement wait is not a
stall: a computer step may legitimately run that long, and with
`EXECUTION_GRANTS` the wait includes the owner's own phone approval.
Settled (`succeeded` or `failed`) and owner-abandoned effects are never
stalls. Revocation is checked against the credential's current state, so an
effect first reported as `return_unsettled` becomes `takeover_unsettled`
(new id) if the owner later revokes that computer.

An unknown effect blocks its step (executor contract, "One effect per step"),
so effect stalls stay reported whatever the step's state, until the effect is
settled or the owner abandons it.

Waiting stall (no effect yet): a claimed assignment (acknowledged or not)
that is not ended, whose lease lapsed, of the step's current running attempt
in a running run of this owner, reports `computer_silent` with
`effectId: null` (the server waits on a computer that went quiet before
dispatch; it gives up after `EXECUTOR_CLAIM_WAIT_MS`). If the computer was
revoked it reports `takeover_unsettled` (defensive: revocation ends live
assignments in the same transaction, so this is not expected). A superseded
attempt, a failed step or a finished run is not a waiting stall.

## Client duties (desktop, phone)

1. Poll about every `pollMs` while a computer session is open (the 15 s lease
   is the finest server signal; faster polling learns nothing).
2. Raise the alert when an `id` appears; clear it when that `id` is gone
   from an answer with `truncated: false`.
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
   `POST /effects/:effectId/abandon` with the `effectHash` from the event,
   offered only when `abandonable` is true, or waiting for the computer's
   settlement. Never execute the effect again because of a stall.
5. A network error or `404` means "no information", never "no stall": keep the
   local alert logic running.

## Phone notice

`packages/api/src/modules/run/executor-stall-notice.ts`, started with the API,
under the same switch. Every 30 s it reads the stalls of every owner with a
recent one, tenant by tenant, and tells the owner's phone about each stuck step:

- only a stall that is still there one round later, so a settlement that is
  just on its way raises nothing (30 to 60 s after it began);
- once per step, whatever its kind changes to; a second time only when the
  action was handed out in between, because then its result is unknown;
- never a stall that began more than an hour ago (restart, switch turned on, an
  old step whose computer was taken away);
- with `EXECUTION_GRANTS`, by what the phone said: nothing after a refusal, a
  stop or an expired question, and "nothing was done" while the approval was not
  used. The list above still has such an effect until its owner gives it up,
  because it blocks its step;
- to the owner of the run only, under the preference for things that need
  attention (`risks`), in the language of the device. The text names no app,
  window or action. The link opens the run (`kind: "run"`); for an action an
  agent asked for, the run that asked.

At most once: the marker in Redis is written before the push. Without Redis
nothing is sent and the next round tries again; a marker that lands late names
the process that wrote it, which then sends. The notice is information; the
screen keeps showing the stall until it is gone.

## Lapsed leases

The same round ends an assignment whose lease lapsed at least the worker's
settlement wait ago (10 min) while its effect is still unknown. By then the
worker has given up, and a lapsed lease cannot be renewed. Nothing is settled
or retried: a late settlement still counts. The stall changes from
`computer_silent` to `return_unsettled`, so its owner can abandon the effect
without revoking the computer. Logged as `executor.lease_ended`. A lease
without an effect is left alone.

## Boundaries and open

- Poll and phone notice. No SSE or relay delivery.
- Owner only. Shared or delegated viewers of a run do not see its stalls.
- Desktop-local handover (the pane's 10 s `take`/`return` timers) has no
  server record, so the server cannot report a local handover that never
  reached the executor contract.
- After an owner change the stall stays with the previous owner
  (the assignment's user), not the new one.
- `turn_overdue` reads `EXECUTOR_SETTLE_WAIT_MS` in the API process; keep it
  equal to the worker's value.
- Newest first: when truncated, the oldest stalls are the ones left out, so a
  client that starts polling late may not see them until others clear.
- A supervised click that ends `unconfirmed` on the desktop and never reached an
  executor effect is not visible here; the desktop shows that itself.
- Clock: classification, the lease and `observedAt` use the database clock;
  `since` of `takeover_unsettled` is the revocation time written by the API
  (application clock).
- No device, live or usability evidence.
