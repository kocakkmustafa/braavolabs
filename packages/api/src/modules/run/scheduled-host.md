# Verified executor on GET /runs/:id (BRA-515 OTO-06)

Read projection over the MOB-04 executor contract (`executor-contract.md`).
Active only when `RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS` and
`EXECUTOR_CONTRACT` are all `true` (all OFF). The host also needs the work
session read on the route (`RUN_RECEIPT_USAGE` and `WORK_SESSIONS`); without
it the host is `unknown` / `none`. With the contract off the route
keeps the earlier `computerLocation` behaviour and adds no field.
It never claims, dispatches, settles or retries anything.

## Fields

`executionHost` is `computer` only when all hold: the viewer owns the run, the
work session and revision are current, exactly one step is running, its
assignment is acknowledged, unended and unexpired, AND it was made by a signed
contract claim (its `executor.claim` audit record) of a computer with an
enrolled, non-revoked executor credential of the same tenant and user.
Otherwise `unknown`.

`executorState` (owner's running attempt only):

| Value | Meaning |
|---|---|
| `online` | live, acknowledged assignment of an enrolled key (host is `computer`) |
| `offline` | enrolled key, but not acknowledged, heartbeat expired, ended or session moved |
| `revoked` | the assigned computer's key was revoked |
| `unverified` | an assignment without a credential or without a signed claim (bare `reserveComputer` path), or an unreadable state |
| `none` | no assignment, not running, no session read, or another viewer |

`executorSettlement` appears when at least one effect was dispatched for the
run (tenant scoped, no computer identity): `steps[]` of
`{ stepId, attempt, status: unknown | succeeded | failed }` and
`successVerified`. It covers dispatched computer effects only (server-only
steps have none). It is true only when the run is `COMPLETED`, no effect of the
run is `unknown`, and every step that has an effect has a `succeeded` effect for
its current attempt. Absent `executorSettlement` means no computer effect was
dispatched (or the contract is off), not success of a computer step. Clients must not show
a computer step as succeeded unless `successVerified` is true, whatever the run
row's own status says. An unreadable settlement is `successVerified: false`.

## Scheduled runs

`link_work_session` links manual runs only, so a scheduled run never has a
work session and no executor can claim it: its steps run on the server worker
and the computer projection stays `unknown` / `none`. Running a scheduled step
on a computer needs a scheduled-run session binding (shared schema, not here).

## Open

- Scheduled-run binding to a work session or another executor-claimable scope.
- Worker integration (MOB-04 b): until the worker waits for signed settlement,
  a run row can say COMPLETED while `successVerified` is false.
- Mobile and desktop do not read `executorState` or `executorSettlement` yet.
- No device, live or usability evidence.
