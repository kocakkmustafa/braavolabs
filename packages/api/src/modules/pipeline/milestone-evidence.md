# Milestone evidence: a run that waits (AJS-09)

`MILESTONE_EVIDENCE_GATE` (off by default). A step with `config.milestone` closes a stage. No later stage starts until an
independent verifier has published a record for the milestone's current result (`scripts/milestone-verification.mjs`,
checked by `milestone-evidence.ts`).

## What happens to the run

| Situation | Run | Who continues it |
|---|---|---|
| The record is missing, expired or belongs to another result | `PAUSED`, no end, no error | a person: `POST /runs/:id/resume` |
| The milestone has completed results that differ, or more than 50 | `PAUSED` as above, but no record can open it | stop it and start a new run |
| The plan changed, was pinned too late or cannot be placed | `FAILED` with the reason | start a new run; `/retry` meets the same gate |
| The pin cannot be read at the start of a delivery | the queue tries again; the last attempt ends it `FAILED` | a person: `/retry` |
| The pin cannot be read at a later step | `FAILED` at once | a person: `/retry` |
| A rerun of a single step without the record | the rerun answers `FAILED`, the run keeps its status | nobody |

There is no new stored state. A waiting run is an ordinary `PAUSED` run, so stop, resume, retry and every older client
work as they are. What it waits for is on record as activity `run.milestone_evidence_missing` with `parked: true`, and a
live follower gets it as the reason of `RUN_STATUS`.

- Finished steps are kept. `/resume` starts at the closed stage, asks for the record again and parks the run again
  while it is missing. No model is asked before the record is there.
- The record does not wake the run. The verifier has no way into the API; publishing and resuming are two people's acts.
- A schedule starts no new run while one of the pipeline waits here (`waiting_milestone` in the skip record); otherwise
  every tick would pay for the first stage again. Stopping or finishing the waiting run frees the schedule.
- A run that a person stops during the check keeps its own status; it is not recorded as `parked`.
- Steps of one stage wait together: the first one parks the run, the others find it parked.

The phone and desktop show such a run as paused. The web also names the milestone: `GET /runs/:id` carries
`waitingFor: { kind: "milestone", name }` while the check is the last thing that happened to the run.

## A person's approval before a stage

The same switch. A step with `config.approveBefore` holds its whole stage (steps with the same `order`) until a person
approves (`stage-approval.ts`). On the first stage this is the approval of the plan, on the last one the approval of the
delivery: the stage that sends or publishes runs only after somebody has seen what came before it. The approval of a
finished run's result is another thing and exists already (`POST /runs/:id/delivery/approve`).

There is one approval system. The question is an ordinary row in `approvals`, answered in the inbox with
`POST /approvals/:id/decide`: who may answer, company membership, 24 hours, Stop, and two answers at once behave as for a
step that needs approval. Answering it needs no Team seat (of all approvals only a yes to a takeover does); starting and resuming a run do.

| Situation | What happens |
|---|---|
| Approved | the stage opens; a job that is delivered twice does not ask twice |
| Refused | the run ends `CANCELLED` |
| Expired | it cannot be approved; stop the run, or the hourly sweep cancels it. Start a new run |
| The plan changed since the run started | the run ends `FAILED`, also when the approval was already given |
| An earlier result, the input or an agent of this or a later stage changed before the stage opened | the approval is worth nothing, the run asks again |
| `/retry` (needs JOB_STATE_DUAL_WRITE) | another attempt: asks again; a recovery after a crash does not |
| `POST /runs/:id/continue` (another provider takes the run over) | the same attempt: a stage that was approved is not asked about again while its approval is valid. The new provider and model are not part of what was approved |
| Earlier milestone without its record | the run waits for the record first, then a person is asked |
| Rerun of one step of such a stage | 409 `stage_approval_requires_retry` |
| Manager run | refused (`FAILED`), as for milestones |

A step that also has `needsApproval` (STEP_APPROVAL_GATE) asks a second time for that step. The gate is a guard against
runs and agents. Whoever may edit the pipeline may also take the gate out for the next run; that is on record as
`pipeline.revision`.

A failed check starts no repair by itself: the stage stays closed and says why.

## Where it is set

The step editor of the workflow page. `GET /pipelines/:id` carries `stageGates: true` only while the switch is on; without
it the form is not shown. A save then takes `true` or `false` (422 `stage_gate_invalid`), and only in a pipeline that runs
its steps in order (422 `stage_gate_needs_order`). A step keeps its other
settings when it is edited, moved or renamed. Restoring an old version takes the steps as they were.

Deleting or moving a step never puts steps of different stages into one, so an approval stays with the steps that had it.
A step that is moved out of its stage goes past the whole next stage and stands alone; the other stages stay as they are.
Only the parallel button joins stages, and the approval of either then holds for both.

A template and a team file carry both gates as `true` or `false`; an odd stored value is written as the runner reads it. The
gates are asked about only where the switch is on. A signed package has no place for them and refuses such a company
(409 `bundle_not_portable`); the unsigned micro-app download is a description with step names only and shows no gates.

## Manager (hierarchical) runs

A manager delegates freely: no delegation belongs to a plan step, so there is no stage that could wait. A manager run
whose plan carries a milestone is refused (`FAILED`), at the start and before every delegation. It is not parked, because
no record could ever open it. Use a sequential pipeline for work with milestones.

The end of a manager run is published like that of any other run: `RUN_COMPLETED` or `RUN_FAILED`, once, by the delivery
that ended it.

## Deployment

The API reads `/run/braavolabs/milestone-verification` (fixed path). Mount the verifier's directory there read-only on every
API and worker. Without the mount every later stage waits.
