# Playbook from a run (EK1-08, BRA-445)

Save a working job as a reusable playbook: one successful, authorized run becomes a
frozen MANUAL pipeline in the same workspace, and every replay is held to the run's limits.

## Capture

`POST /api/v1/marketplace/templates/playbooks/from-run` `{ runId, name? }` (strict body).
Flag `PLAYBOOK_CAPTURE=true` (off by default: 404). Answers 201 with
`{ pipelineId, companyId, name, sourceRunId, cap, capSource, definitionDigest, agentsDigest }`.

Refused unless all hold (one serializable transaction):

| Rule | Refusal |
| --- | --- |
| caller is a member of the run's workspace, same tenant | 404 |
| caller is the run owner or tenant ADMIN+ | 403 |
| run COMPLETED, `state` COMPLETED when set, `resultStatus` not UNVERIFIED | 409 |
| at least one step, every step COMPLETED | 409 |
| started by a person (`ownerUserId`) | 409 |
| every approval APPROVED (none PENDING, REJECTED, EXPIRED) | 409 |
| delivery approved by a person (`deliveryApprovedAt`, `deliveryApprovedById`) | 409 |
| stored job budget parses and the run did not overshoot it (strict), cost not above `budgetUsd` | 409 |
| pipeline and every workspace agent unchanged since the run was created | 409 |
| workspace not ARCHIVED; source is not itself a playbook; run not captured before | 409 |

Writes the pipeline (`trigger MANUAL`, `enabled false`, no schedule, same steps and
topology) with `config.playbook` and one `playbook.capture` activity row (source run,
pipeline, delivery approver, approval count, digests, cap). No approval or spend grant
is copied: a replay asks for its own approvals.

## Inheritance

- Permissions: `agentsDigest` pins the workspace agent set (ids and `updatedAt`). Any
  added, removed or edited agent (tools, autonomy, model, prompt) blocks the replay.
- Cap: the run's `jobBudget` limits, `budgetUsd` as `maxUsd` when lower, and the
  observed step count as `maxSteps` when the run had no step limit (`capSource`
  says `inherited` or `observed` per dimension).

## Replay limit

`POST /pipelines/:id/run` (and `/paired-review`) on a playbook, before the quota claim:
damaged marker, trigger not MANUAL, changed steps/topology or changed agents → 409.
The request budget may only tighten the cap: a dimension above it → 409, a missing
one is filled from the cap. The stored run `jobBudget` is the capped budget, so the
existing governance, retry and spend checks enforce it. `PATCH /pipelines/:id`
(trigger, schedule, steps) and revision restore → 409 on a playbook; name,
description and `enabled` stay editable. Ordinary pipelines are unchanged.

## Not covered

- Mobile/desktop UI to capture or list playbooks (API only).
- A company template export (`file/export`, `publish`) drops `config`, so a playbook
  exported to another workspace loses its cap there.
- Company-level settings (`company.config`) are not pinned.
- MAL-12 signed skills can read provenance from the `playbook.capture` activity row;
  no signature here.
