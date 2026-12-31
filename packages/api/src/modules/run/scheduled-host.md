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
Otherwise `unknown`, or `server` when a server process is proven to work on the
run (below).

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
its current attempt, or took an earlier one over (below), and no step has
`executor.reaction: "not-checked"` in its output: such an input was sent, and nobody saw what the app did with it
(`executor-contract.md`, "Done and only sent"). Absent `executorSettlement` means no computer effect was
dispatched (or the contract is off), not success of a computer step. Clients must not show
a computer step as succeeded unless `successVerified` is true, whatever the run
row's own status says. An unreadable settlement is `successVerified: false`.

## Server work and the lists of runs (MOB-04)

With `RUN_EXECUTION_HOST` on, `executionHost` is on `GET /runs/:id` and on every `RUNNING` row of `GET /runs` and
`GET /dashboard/runs` (`run-host.ts`). The lists carry the word only, never the computer or `executorState`. The answers are
`Cache-Control: private, no-store`. With it off there is no field, no extra query and no Redis traffic.

- `server`: every running step has a model loop in a server process that began a turn within the last 60 seconds. A loop in the
  answering process is read from its memory, a loop in another process (the worker) from a Redis marker.
- The marker (`run:server-loop:v1:` and a hash of tenant, run, step and `startedAt`) is written at each turn, holds the time
  of the turn, expires after 60 seconds and is deleted when the loop ends. A failed write never disturbs the loop. A read
  waits at most 500 ms; no answer is `unknown`.
- With `COMPUTER_ASSIGNMENTS` on, `server` also requires that no assignment, in any state, exists for the running attempt.
  Such an answer has no `executorState`. An assigned attempt is `computer` or `unknown`, never `server`.
- `computer` on a list row has the proof described above, for the owner of the run only. It is looked up only for
  assignments with a live lease, without the costs of the session.
- A model turn longer than 60 seconds, two loops for one step in one process, or anything unreadable is `unknown`.
- A server process killed in a turn cannot delete its marker: `server` can stay for up to 60 seconds after it.
- The heartbeat, the input, the query and device data are never proof.

## Scheduled runs

A schedule can use the computer of the person who set it up (`modules/pipeline/schedule-session.ts`), without an approval
per run. Active only with `WORK_SESSIONS` and the executor contract on (both OFF); otherwise a scheduled run has no owner
and its computer steps fail closed, as before.

- **Who:** the person who last created the schedule, changed its steps, trigger or time, restored a revision or switched
  it on again. They must be a member of the company with an open account and, with `TEAM_SEATS` on, a seat in a Team plan
  (`team-seats/gate.ts`, `mayAutomate`). Pausing ends nothing; whoever resumes lends their
  own computer. A change of the name alone, or a save that changes nothing, takes a schedule from nobody. Allowing a step to
  ask for actions (`computer-scope`) binds only a schedule without a step that runs on a computer; taking it back never binds.
- **When:** only for a pipeline with a step that runs on a computer (`config.executionHost`), or one whose owner allowed a
  step to ask for actions there (`computer-scope`).
- **What was agreed to:** two digests in `activity_log` (`schedule_session.bind`): the steps and the time (`definition`), and who does
  the steps (`team`): every agent a step names with its instructions, tools, model and settings, and the name of the company, which
  stands in their prompt. At every tick, under the schedule's lock, the digests, the membership and the seat are checked again, for
  the new run. On a mismatch the session closes
  (`schedule_session.close`, with the reason) and the run goes on without a computer until a person saves the schedule again.
- **An agent changes:** when the owner of the session changes it (edit, rollback, promoted variant), their schedules go on with it
  (`followOwnChange`). When anybody else does, or the company gets another name, the session ends at the next tick (`agent_changed`).
- **A run that already exists** (parked and approved later, or retried, also by somebody with a seat) asks for the seat of
  its owner again whenever it would use their computer (`mayRunUseComputer`): offer, claim, dispatch, the question to the phone,
  the release of the work and once more after the grant was used, and the asking of an agent. Without one the step ends as FAILED
  with the reason, or the agent hears `no_seat`. Work that was dispatched but provably never released (`EXECUTION_GRANTS` on, no grant
  used) is taken back (`takeBackEffect`), so a retry is free once there is a seat (`/retry` clears
  the end of the last try: a run with one is offered to no computer). Only the attempt that
  dispatched takes back: after a pause or a crash in between, the next one ends as unknown and the owner gives the effect up. What a computer already has is waited for
  and settled. Without `EXECUTION_GRANTS` nobody can tell whether it was read: the step then waits for the settlement and ends as unknown.
  A run started by hand needs no seat here.
- **The run** gets that person as its owner and joins the schedule's work session in the same transaction. A session is
  replaced after 50 runs, or when the owner of one of its runs was changed.
- **Money:** the company pays for the model calls. The owner's own provider key is never used for a run of a schedule.
- **Approvals of risky actions are unchanged:** an action an agent asks for inside a scheduled run is read and signed by
  its owner. It is a run of its own in the same session and counts neither as an attempt of the schedule nor for a digest.
- `GET /pipelines/scheduled` gives that person, and nobody else, the schedule's newest run as `computerRun`, when it is theirs.
- **Also follows from the owner:** team rules for models apply to that person's role, and job alerts of the run go to them.

Pipelines written by an import, a template or a script have no session until a person saves or resumes the schedule.

## Adopted results

An attempt that finds the effect of its step already settled as succeeded takes that result over and never runs it again
(`executor-worker.ts`). The step's output names the effect, and `successVerified` accepts it when it is a succeeded effect
of this very step.

## Open

- An action an agent asked for is settled on its own run (`pca_`). The run that asked shows no `executorSettlement` for it,
  neither proven nor not proven; the question itself shows its result.
- The agents are compared when a run is made, not again while it runs: a run that already exists goes on with the agent as it is
  then. What an agent may ask for on the computer has its own digest, read at every step (`computer-scope`).
- A schedule whose session passes to somebody else between the first read of a tick and its locks can meet the closing of
  that person's account in the opposite lock order; Postgres then ends one of the two, and a tick lost so is not repeated.
- With `COMPUTER_TARGET` on (KOD-02, `computer-target.md`), a schedule whose only step runs on a computer and stores its own
  work (`config.input` with a `kind`) is skipped at every tick with the reason `computer_task`, also when it has a session: such
  a task waits for a person to choose the computer. It fails closed. Before both are switched on, a schedule needs a named
  computer of its owner, or this skip must let schedules with a session through.
- No device, live or usability evidence.
