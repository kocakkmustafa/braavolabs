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
its current attempt, or took an earlier one over (below). Absent `executorSettlement` means no computer effect was
dispatched (or the contract is off), not success of a computer step. Clients must not show
a computer step as succeeded unless `successVerified` is true, whatever the run
row's own status says. An unreadable settlement is `successVerified: false`.

## Scheduled runs

A schedule can use the computer of the person who set it up (`modules/pipeline/schedule-session.ts`), without an approval
per run. Active only with `WORK_SESSIONS` and the executor contract on (both OFF); otherwise a scheduled run has no owner
and its computer steps fail closed, as before.

- **Who:** the person who last created the schedule, changed its steps, trigger or time, restored a revision or switched
  it on again. They must be a member of the company with an open account. Pausing ends nothing; whoever resumes lends their
  own computer. A change of the name alone asks nobody.
- **When:** only for a pipeline with a step that runs on a computer (`config.executionHost`), or one whose owner allowed a
  step to ask for actions there (`computer-scope`).
- **What was agreed to:** a digest of the steps and the time, in `activity_log` (`schedule_session.bind`). At every tick,
  under the schedule's lock, the digest and the membership are checked again. On a mismatch the session closes
  (`schedule_session.close`, with the reason) and the run goes on without a computer until a person saves the schedule again.
- **The run** gets that person as its owner and joins the schedule's work session in the same transaction. A session is
  replaced after 50 runs, or when the owner of one of its runs was changed.
- **Money:** the company pays for the model calls. The owner's own provider key is never used for a run of a schedule.
- **Approvals of risky actions are unchanged:** an action an agent asks for inside a scheduled run is read and signed by
  its owner. It is a run of its own in the same session and counts neither as an attempt of the schedule nor for a digest.
- `GET /pipelines/scheduled` gives that person, and nobody else, the newest such run as `computerRun`.

Pipelines written by an import, a template or a script have no session until a person saves or resumes the schedule.

## Adopted results

An attempt that finds the effect of its step already settled as succeeded takes that result over and never runs it again
(`executor-worker.ts`). The step's output names the effect, and `successVerified` accepts it when it is a succeeded effect
of this very step.

## Open

- No device, live or usability evidence.
