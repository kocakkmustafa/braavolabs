# Milestone evidence: a run that waits (AJS-09)

`MILESTONE_EVIDENCE_GATE` (off by default). A step with `config.milestone` closes a stage. No later stage starts until an
independent verifier has published a record for the milestone's current result (`scripts/milestone-verification.mjs`,
checked by `milestone-evidence.ts`).

## What happens to the run

| Situation | Run | Who continues it |
|---|---|---|
| The record is missing, expired or belongs to another result | `PAUSED`, no end, no error | a person: `POST /runs/:id/resume` |
| The plan changed, was pinned too late or cannot be placed | `FAILED` with the reason | nobody: start a new run |
| The pin cannot be read at the start | the queue tries again; the last attempt ends it `FAILED` | nobody |
| A rerun of a single step without the record | the rerun answers `FAILED`, the run keeps its status | nobody |

There is no new stored state. A waiting run is an ordinary `PAUSED` run, so stop, resume, retry and every older client
work as they are. What it waits for is on record as activity `run.milestone_evidence_missing` with `parked: true`, and a
live follower gets it as the reason of `RUN_STATUS`.

- Finished steps are kept. `/resume` starts at the closed stage, asks for the record again and parks the run again
  while it is missing. No model is asked before the record is there.
- The record does not wake the run. The verifier has no way into the API; publishing and resuming are two people's acts.
- Steps of one stage wait together: the first one parks the run, the others find it parked.

## Manager (hierarchical) runs

A manager delegates freely: no delegation belongs to a plan step, so there is no stage that could wait. A manager run
whose plan carries a milestone is refused (`FAILED`), at the start and before every delegation. It is not parked, because
no record could ever open it. Use a sequential pipeline for work with milestones.

The end of a manager run is published like that of any other run: `RUN_COMPLETED` or `RUN_FAILED`, once, by the delivery
that ended it.

## Deployment

The API reads `/run/braavolabs/milestone-verification` (fixed path). Mount the verifier's directory there read-only on every
API and worker. Without the mount every later stage waits.
