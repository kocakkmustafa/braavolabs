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
| run COMPLETED, `state` COMPLETED when set, `resultStatus` not UNVERIFIED (except below) | 409 |
| at least one step, every step COMPLETED | 409 |
| started by a person: `trigger` `manual` and `ownerUserId` set | 409 |
| every approval APPROVED (none PENDING, REJECTED, EXPIRED) | 409 |
| delivery approved by a person (`deliveryApprovedAt`, `deliveryApprovedById`) | 409 |
| stored job budget parses and the run did not overshoot it (strict; `timeoutMs` is per run leg and not re-checked), cost not above `budgetUsd` | 409 |
| pipeline and every workspace agent unchanged since the run was created, every step's agent still present | 409 |
| workspace not ARCHIVED; source is not itself a playbook; run not captured before | 409 |

The receipt marks every run without a diff, a test and a pull request as UNVERIFIED, also a job that has none by nature.
Refusing all of them left no run to save once `JOB_STATE_DUAL_WRITE` is on. `run/machine-check.ts` lets such a run through
only when every tool its agents have, and every tool it called, is a built-in tool that cannot touch code, and its receipt
holds no diff, test or pull request. Every step must also have run in the server's own agent loop, which stores the provider it
called: a step on an enrolled computer or in the local claude program can do work that leaves no tool call. A connector's
tool, an unknown agent, no tool call or no receipt refuses. What the job's text asks for is not looked at. The result
stays UNVERIFIED; the person who approved the delivery is the check, and the signed statement says so.

Writes the pipeline (`trigger MANUAL`, `enabled false`, no schedule, same steps and
topology) with `config.playbook` and one `playbook.capture` activity row (source run,
pipeline, delivery approver, approval count, digests, cap). No approval or spend grant
is copied: a replay asks for its own approvals.

## Inheritance

- Permissions: `agentsDigest` pins the workspace agent set (ids and `updatedAt`). Any
  added, removed or edited agent (tools, autonomy, model, prompt) blocks the replay.
- Cap: the run's `jobBudget` limits, `budgetUsd` as `maxUsd` when lower (0 means no
  budget), the observed step count as `maxSteps` when the run had no step limit, and
  the observed settled cost as `maxUsd` when the run had no USD limit and spent
  something (`capSource` says `inherited` or `observed`). A run that spent nothing and
  had no USD limit leaves `maxUsd` open (a 0 limit would stop before the first step).

## Replay limit

`POST /pipelines/:id/run` (and `/paired-review`) on a playbook, before the quota claim:
damaged marker, trigger not MANUAL, changed steps/topology or changed agents → 409.
The request budget may only tighten the cap: a dimension above it → 409, a missing
one is filled from the cap. The stored run `jobBudget` is the capped budget, so the
existing governance, retry and spend checks enforce it. `PATCH /pipelines/:id`
(trigger, schedule, steps) and revision restore → 409 on a playbook; name,
description and `enabled` stay editable. Ordinary pipelines are unchanged.

Runner gate (`playbookRunRefusal`, execution start in `pipeline/runner.ts`, every path):
a playbook run executes only when its run `trigger` is `manual`, the pipeline is MANUAL,
digests match and the stored `jobBudget` sets every capped dimension within the cap;
otherwise the run is marked FAILED (`Playbook replay refused (<reason>)`) before any step.
This covers start paths that never pass `POST /run`, such as the webhook template
install (`webhook/router.ts`, which can still set `trigger WEBHOOK` on a playbook) and
the scheduler.

## Not covered

- Mobile/desktop UI to capture or list playbooks (API only).
- A company template export (`file/export`, `publish`) drops `config`, so a playbook
  exported to another workspace loses its cap there.
- Company-level settings (`company.config`) are not pinned. MCP tool bindings and
  preferences (`mcp_bindings`, `mcp_preferences`) live outside `agents` and are not in
  `agentsDigest`; pin the ONY-06 policy epoch (#761) once merged.
- The webhook template install does not refuse a playbook up front (file held by
  another writer); the runner gate fails those runs instead.
- The signed statement about a playbook's run (MAL-12) is in `playbook-provenance.md`.
