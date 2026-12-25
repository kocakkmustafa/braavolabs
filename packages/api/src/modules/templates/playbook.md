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
| stored job budget parses and the run did not overshoot it (strict), cost not above `budgetUsd` | 409 |
| `timeoutMs`: the last leg (`startedAt` to `completedAt`) within it; missing or reversed times refuse. Earlier legs leave no times and were held by the runner | 409 |
| pipeline, workspace settings and every workspace agent unchanged since the run was created, every step's agent still present | 409 |
| since then no MCP binding issued, replaced or revoked and no tool preference saved for the run owner and these agents, and no connector they name installed again, revoked or removed | 409 |
| workspace not ARCHIVED; source is not itself a playbook; run not captured before | 409 |

The receipt marks every run without a diff, a test and a pull request as UNVERIFIED, also a job that has none by nature.
Refusing all of them left no run to save once `JOB_STATE_DUAL_WRITE` is on. `run/machine-check.ts` lets such a run through
only when every tool its agents have, and every tool it called, is a built-in tool that cannot touch code, and its receipt
holds no diff, test or pull request. Every step must also have run in the server's own agent loop, which stores the provider it
called: a step on an enrolled computer or in the local claude program can do work that leaves no tool call. A connector's
tool, an unknown agent, no tool call or no receipt refuses. What the job's text asks for is not looked at. The result
stays UNVERIFIED; the person who approved the delivery is the check, and the signed statement says so.

Every 409 carries a code `playbook_capture_<reason>` and the 403 `playbook_capture_not_owner`, so a client can say why in
its own language (`CAPTURE_REFUSALS` in `playbook.ts`). One exception: a job whose own playbook marker is unreadable answers
`playbook_damaged`.

Writes the pipeline (`trigger MANUAL`, `enabled false`, no schedule, same steps and
topology) with `config.playbook` and one `playbook.capture` activity row (source run,
pipeline, delivery approver, approval count, digests, cap). No approval or spend grant
is copied: a replay asks for its own approvals.

## Inheritance

- Permissions: `agentsDigest` pins the workspace agent set (ids and `updatedAt`). Any
  added, removed or edited agent (tools, autonomy, model, prompt) blocks the replay.
- Connector permissions: `authorityDigest` pins what the owner of the source run (`permissionsOf`) may do through the
  connector tools of these agents (`mcp_bindings`, `mcp_preferences`), and the installed connectors those agents name:
  account revision, scopes, server address and the server's description of the named tools (it decides their approval
  class). Installing a connector again in place, a refresh that changes a named tool, or adding or removing one ends the
  replay. So does saving or removing a connection (`integrations`) of the workspace; testing one does not. At capture any of
  these since the run refuses it, also a refresh that changed nothing. Known gap there: a publisher's new path on the same
  host between the run and the save has no date to compare; from the save on it is pinned.
  A renewed binding with the same limits keeps it. Another member's binding is that member's own authority and does not
  count; expiry, pause and revocation only take access away and stay with the live tool gate.
- Settings: `settingsDigest` pins `company.config`, the team approval floor, description and primitives. Left out are the
  incoming webhook secrets and the monthly limit (`NOT_PINNED`), which are enforced live. A new setting counts by default. At
  capture there is no record of which setting moved, so any edit of the workspace after the run refuses it, these included.
- Why not the ONY-06 policy epoch: it is one counter for the whole tenant and moves when any member joins or an agent of
  any workspace is edited, so every playbook would end each time. The digests cover the same inputs for one workspace.
- Cap: the run's `jobBudget` limits, `budgetUsd` as `maxUsd` when lower (0 means no
  budget), and the observed step count as `maxSteps` when the run had no step limit
  (`capSource` says `inherited` or `observed`). A run without a USD limit leaves `maxUsd`
  open: a cost is not a limit anybody set, and it is always below the highest possible price
  that `PROVIDER_SPEND_CAP` sets aside for a call, so such a replay could not start. The plan's,
  the company's and the other budgets hold for a replay as for any run. A `maxUsd` that an earlier
  capture marked `observed` is not applied.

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
otherwise the run is marked FAILED (`Playbook replay refused (<reason>)`) before its next step. On purpose this holds at
every pickup, also after an approval: a replay does not go on with agents, settings or permissions nobody approved.
This covers start paths that never pass `POST /run`, such as the scheduler. The gate checks all four digests, so a start
that waits in the queue is refused when the workspace changes before it is picked up. The webhook template install
refuses a playbook up front (409, `assertPlaybookEdit`).

`POST /runs/steps/:id/rerun` executes a step outside the runner, so it would skip this gate and the limits on steps,
tokens and time. It is refused for every playbook, also a damaged one (409 `playbook_step_rerun_refused`), before anything
is written. `POST /runs/:id/retry` goes through the runner and its gate.

## List

`GET /api/v1/marketplace/templates/playbooks?companyId&cursor&limit` (same flag; off: the path is an ordinary template
slug, as before). Newest first, only workspaces the caller may see. Each item: `id, companyId, name, description,
createdAt, stepCount, sourceRunId, imported, cap, capSource, refusal`. `refusal` is the code a start would get now, or
null; a damaged playbook is listed with `playbook_damaged` and no cap. Phone and desktop use this list and the capture
route behind their own build switches.

## Team files and templates

An export (`file/export`, `publish`) carries one setting of a playbook: `config.playbookCap`. Everything else in `config`
still stays behind, and a file without a playbook is byte-identical to before. The import takes the cap only on a MANUAL
job and writes an imported marker: no source run, no agent or permission pins (the agents are new there and need set-up
first). The cap and the start by hand are held at every start. Its steps can be edited, because a file carries no
instructions; saving its first good run freezes them. With the flag off an import with a cap is refused (409 `playbooks_off`). A damaged playbook is not exported (409). Older clients refuse
a file with a cap instead of dropping it; update clients first.

A published template shows its cap to whoever may read the template.

## Not covered

- A micro-app's export manifest has its own format and carries no playbook cap.
- An approved action on an outside automation platform is sent when it is approved, before the gate of the next pickup.
- The signed statement about a playbook's run (MAL-12) is in `playbook-provenance.md`.
