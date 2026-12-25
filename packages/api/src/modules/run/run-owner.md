# One owner per run (`RUN_SINGLE_OWNER`, default `false`)

With the switch on, exactly one worker works on a run at a time. Off, no column is written and nothing below
happens except what is named "with the switch off as well".

## How

- `takeRun` locks the run and, if nobody holds it, raises `runs.owner_fence` by one and sets `owner_until` (90 s, database clock). The
  owner renews every 20 s and before it starts new work; it gives the run back (`owner_until = NULL`) however its work ends.
- A job that meets a held run waits in the queue (1 s, doubling to 30 s) and uses up no attempt.
- Taking a run whose last owner disappeared first parks its `RUNNING` steps in the same transaction. Step writes require
  `RUNNING` + the step's own `startedAt`, and run writes require the fence number, so a worker that comes back late changes nothing.
- With the switch off as well (`pipeline/goes-on.ts`): a step whose last attempt was paused after a saved turn goes on from there on
  the same row, and so does a step that had gone on once and was cut. A first attempt that was cut (its row still says `RUNNING`) goes on
  only with the switch on; off, it starts over, and what its saved turns did can happen again. A step that failed stays failed when the run is picked up again, and the run ends with it. Only a person's retry of the run,
  or a rerun of the step, starts it over. A signed step goes on as its gate says. When another agent was assigned after a step had begun, the
  step fails with a text that says so, and a retry lets the new agent start from the beginning. The retry button needs
  `JOB_STATE_DUAL_WRITE`; without it a person starts a new run.
- What a person wrote is used once, in the write that saves the turn. A step that starts over is shown again what stands in the turns it leaves.
- A parked step with saved turns goes on after the last saved one. Without saved turns it starts again. A step on the member's own
  computer keeps its own binding (`executor-worker.ts`); a manager's row is decided by `recordManagerDispatch`.
- The step rerun route owns the run as well: `409 RUN_BUSY` while a worker has it, `409 RUN_RECOVERING` while it waits for recovery,
  and once `409 RERUN_UNKNOWN` after a rerun that was cut off inside an outside action.

## Outside actions

Directly before a tool runs that may leave a trace, `run_steps.outside_action_at` is set; saving the turn with its results clears it in
the same write. If the next owner finds it set, nobody knows whether the action happened: the run ends as `FAILED` with a plain text
and the action is not repeated. In a manager run the manager's row carries the mark as well until the manager's own turn is saved, because
a manager that is asked again may word the task differently. A handoff leg that was cut off goes on from its own saved turns. A turn that called tools and could not be saved ends the step. New built-in tools count as leaving a trace unless they are in `NO_TRACE`.

`RUN_TASK_EFFECTS` is not required: this note works without it. With both on, both apply.

A model answer that was paid for but never arrived cannot be recognised; that turn is asked again, once per takeover.

A manager run that ends here can show a little less than it cost: the larger of its last saved total and the sum of its steps.

## Sweep

Once a minute, a `RUNNING` run that had an owner, has had none for two minutes and has no live job gets one (`PENDING` runs belong to
`pending-sweeper.ts`). After three such rounds without an end it becomes `FAILED` (`RUN_ORPHANED`). Never swept: a run that waits for a person or for its own
computer, one that has no job by design, and one that never had an owner. A dead worker's job counts as live until the queue notices, so recovery can take
about ten minutes.

## What differs from two jobs at once

An approval in a parallel group is continued when the other steps of that group have ended, not beside them.

## Turning it on

Workers of an older version know no ownership. Migration first; then the new version everywhere with the switch off; stop every old worker; then
the switch on with the same value for api and worker. Off again: let the workers finish first.
