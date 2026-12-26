# One owner per run (`RUN_SINGLE_OWNER`, default `false`)

With the switch on, exactly one worker works on a run at a time. Off, no run is
owned, nothing is swept and no owner column is written; what holds with the switch off as well says so.

## How

- `takeRun` locks the run and, if nobody holds it, raises `runs.owner_fence` by one and sets `owner_until` (90 s, database clock). The
  owner renews every 20 s and before it starts new work; it gives the run back (`owner_until = NULL`) however its work ends.
- A job that meets a held run waits in the queue (1 s, doubling to 30 s) and uses up no attempt.
- Taking a run whose last owner disappeared first parks its `RUNNING` steps in the same transaction. Step writes require
  `RUNNING` + the step's own `startedAt`, and run writes require the fence number, so a worker that comes back late
  changes nothing of the run or its steps. What it had already sent outside is not called back.
- With the switch off as well (`pipeline/goes-on.ts`): a step whose last attempt was paused after a saved turn goes on from there on
  the same row, and so does a step that had gone on once and was cut. A first attempt that was cut (its row still says `RUNNING`) goes on
  only with the switch on; off, it starts over, and what its saved turns did can happen again. A step that failed stays failed when the run is picked up again, and the run ends with it. Only a person's retry of the run,
  or a rerun of the step, starts it over. A signed step goes on as its gate says. When another agent was assigned after a step had begun, the
  step fails with a text that says so, and a retry lets the new agent start from the beginning. The retry button needs
  `JOB_STATE_DUAL_WRITE`; without it a person starts a new run.
- What a person wrote is used once, in the write that saves the turn. A step that starts over is shown again what stands in the turns it leaves.
- A parked step with saved turns goes on after the last saved one. Without saved turns it starts again. A step on the member's own
  computer keeps its own binding (`executor-worker.ts`); a manager's row is decided by `recordManagerDispatch`.
- A question to a person and the run that waits for it are written in one transaction (`open-card.ts`, with the switch off as well). A run that
  is `RUNNING` with an open question can only come from an older version. It is left alone until the answer. Then the answer's own job or the sweep takes it up, and the same action uses that approval once. A no ends the run, except for a sandbox escape or a handoff proposal. A
  question nobody answered in time is asked again. A worker that comes back late takes no question back. When the queue starts such a run
  again before the answer, a tool that is not paid can ask a second time: two cards for one action, each of them allows it once.
- The step rerun route owns the run as well: `409 RUN_BUSY` while a worker has it, `409 RUN_RECOVERING` while it waits for recovery,
  and once `409 RERUN_UNKNOWN` after a rerun that was cut off inside an outside action.

## A rerun of a step on a run that is over

The run keeps the state it ended in: a rerun never makes it look running, to the owner check or to anybody else. What says "this step works,
asked for by a person" is the rerun's stand (`rerun-stand.ts`): the state and the end time the route found the run in. The turn boundary, the
tool journal (`RUN_TOOL_LOOP`) and the effect mark (`RUN_TASK_EFFECTS`) let the step work as long as the run still stands exactly so.
A cancel, a stop, a retry of the run or a rolled back attempt ends that. When the run was started again meanwhile, the rerun's attempt ends
as `ROLLED_BACK`, because the run then does the step itself.

The protection against doing an action twice is the same as in a run. The limit of the same tool in a row counts for the rerun alone: the
step fails with a text that says so. `PROVIDER_SPEND_CAP` still refuses the rerun of an ended run before anything is sent (see
`../spend-cap/spend-policy.md`).

With `RUN_TASK_EFFECTS` on, a step whose action was not allowed to start does not end as `COMPLETED`, for every caller. The mark stands on the
saved result of the call (`agent/action-refused.ts`), so it is still there after a pause, an approval or a change of worker. When the run was
only waiting, the model is asked to call again with exactly the same input; if it does not, or words the call differently, the step ends
`FAILED`.

## Outside actions

Directly before a tool runs that may leave a trace, `run_steps.outside_action_at` is set; saving the turn with its results clears it in
the same write. A turn that is cut in the middle is saved too (with the switch off as well); the mark then stays while a call has no known result. If the next owner finds it set on any step that did not end well (cut off, stopped or failed), nobody knows whether the
action happened: the run ends as `FAILED` with a plain text and the action is not repeated, also after a global stop and a resume. The marks are
cleared with that text: a person who then starts the run again knows what may happen twice. In a manager run the manager's row carries the mark as well until the manager's own turn is saved, because
a manager that is asked again may word the task differently. When the note itself cannot be written, the turn ends and that tool is not run; calls beside it may have run. A handoff leg that was cut off goes on from its own saved turns. A turn that called tools and could not be saved ends the step. New built-in tools count as leaving a trace unless they are in `NO_TRACE`.

`RUN_TASK_EFFECTS` is not required: this note works without it. With both on, both apply.

A model answer that was paid for but never arrived cannot be recognised; that turn is asked again, once per takeover. In a
manager run all turns of a delegate may be paid again when the manager words the task differently.

What a run has paid is written while it works, for a manager run the manager's and its delegates' turns together, with the switch off as
well. The limits that read the run's cost see it at their next check. At most the turn under way is missing, and the last paid turn of a worker that lost the run.

## Sweep

Once a minute, a `RUNNING` run that had an owner, has none now, was not changed for two minutes and has no live job gets one (`PENDING` runs belong to
`pending-sweeper.ts`). After three such rounds without an end it becomes `FAILED` (`RUN_ORPHANED`). Never swept: a run that waits for a person or for its own
computer, one that has no job by design, and one that never had an owner. A dead worker's job counts as live until the queue notices, so recovery can take
about ten minutes.

## What differs from two jobs at once

An approval in a parallel group is continued when the other steps of that group have ended, not beside them.

## Limits, with the switch on

- A run can end as "not known" although nothing was lost: a step of the local command line saves no turns, a turn cut under `RUN_TOOL_LOOP`
  is not saved, and an attempt that failed with its mark set counts also when a newer attempt of the step completed. It is the safe side: a
  person looks and starts the run again.
- A tool that timed out after its request had left is an ordinary error for the model; the saved turn clears the mark. The model may ask again.
  A rerun of a step that ended as failed with its mark set does not stop a second rerun; a person asked for each of them.
- A worker that lost the run can still add rows to `tool_calls`. They are kept on purpose: they say what really ran.
- The budget is checked before a delegation with the cost on record. The turn of the manager and the delegates under way come on top.

## The proof

`__tests__/db/break-every-write.db.test.ts` runs whole runs on a real database, lets the worker disappear at a write, lets the next one go on,
and compares what a person sees, what was sent and what was paid. The runs stand in `break-scenarios.ts`, each in up to three positions of the switches.

- Always, in the pipeline: the moments named in `FIXED`. These are the ones at which a repair was once needed, and the first and last write of
  each run. A run without its names, or a name that is no longer reached, is an error.
- Before the switch is turned on, and after a change to how runs are written: every write of every run, about a quarter of an hour. In `packages/api`,
  with the variables of the database tests set: `BREAK_EVERY_WRITE=true npx vitest run --maxWorkers=1 src/__tests__/db/break-every-write.db.test.ts`.
  `BREAK_REPORT=<file>` also writes the count of each run to that file.

## Turning it on

Workers of an older version know no ownership. Migration first; then the new version everywhere with the switch off; stop every old worker; then
the switch on with the same value for api and worker. Off again: let the workers finish first.
