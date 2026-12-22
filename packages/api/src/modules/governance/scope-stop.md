# Global Stop and agent locks (BRA-230 / ONY-05)

OFF unless `GOVERNANCE_SCOPE_STOP=true`. Off, engage and list answer 404 and the governance gate skips the check; release stays available so a latch left from before can be cleared (it would otherwise come back when the flag is turned on again).

## How it differs from single-run Stop

| | `POST /runs/:id/stop` | Global Stop / agent lock |
|---|---|---|
| Target | one run | every run of the tenant, of one company, or every run that can reach one agent |
| After | nothing remains; the next run starts normally | a latch stays engaged and refuses every run in scope until released |
| Audit | `run.stop` | `governance.global_stop` / `governance.agent_lock` (+ `run.stop` per cancelled run with `details.scopeStop`) |

## Routes (`/api/v1/governance`)

- `POST /scope-stop` `{ scope: "tenant" }` or `{ scope: "company" | "agent", id, reason? }`: tenant ADMIN (`governance:hard-stop`); company and agent scopes also need company membership (else 404). Engages the latch first, then cancels every stoppable run in scope (RUNNING, PAUSED, WAITING_APPROVAL, PENDING), one transaction per run, approvals closed first (same lock order as single-run Stop). Answers `{ latchId, stopped, ended, failed }`; `success` is false when any run could not be cancelled (the latch stays engaged).
- `POST /scope-stop/release` same body without `reason`: releases every engage row of that scope that is active now. Cancelled runs stay cancelled.
- `GET /scope-stop`: active latches the caller may see (tenant latch, own companies, their agents).

## Enforcement

`runGovernanceChecks` checks the latch first, before every order group of the sequential runner and before every delegation of the hierarchical runner, so a run that starts, resumes or is approved after the fan-out is failed by the runner before its next step (result `hard_stop`, audited as `governance.scope_stop` and pushed). The refusal is not a per-run hard-stop record, so after release a retried run passes again. An unreadable ledger refuses the run (fail closed) the same way, without a lasting mark.

Outside `runGovernanceChecks` the same latch is checked by:

- **Hierarchical loops** (`pipeline/hierarchical-runner.ts`): before the manager starts and before every model turn and tool call of the manager and its workers. The first refusal is final for that delivery: the run is FAILED with the stop as its reason, even if the manager still answers. A refused worker's step stays PENDING, so a saved checkpoint is kept and it does not count toward the loop stop (without a checkpoint a retry uses a new row and this one stays PENDING as the record). A run the fan-out already cancelled is parked by the normal turn-boundary check instead.
- **Step rerun** (`POST /runs/steps/:id/rerun`): 409 `scope_stop_engaged` before anything is written; audited with the step and the user, not pushed (the caller has the answer).
- **Scheduled ticks** (`processScheduledTick`): no run is created and no quota is claimed, so a stop cannot trip the scheduled-failure pause. Logged as `pipeline.schedule.skip` with reason `scope_stop`; one row per refused tick (best effort, like every tick skip); the slot stays consumed (no catch-up after release).

A failed read is retried once, then refused. Every refused run or rerun is audited; the push goes out once per run and latch, so a retry under the same latch stays silent. A refusal without a latch (unreadable ledger) always pushes.

Agent reach is a superset of the executor matcher: exact role or name, case-insensitive name, loose prefix/contains, an executed step on the agent, the manager agent, and every HIERARCHICAL run of the agent's company (its manager may delegate to any agent).

## State

Append-only rows in `activity_log` (the pattern of `governance.hard_stop` and the paid-spend record). An engage row is active until a release row of the same scope and matching action names its id. No row ordering is used, so concurrent engage and release cannot race: a release releases exactly what it saw; an engage committed alongside stays active.

## Not covered (remaining gap)

- An external executor is not gated.
- The work already in flight inside one step (or one model call or tool call of a hierarchical loop) finishes; the halt happens at the next check. A step rerun is checked once, before it starts: its run is usually FAILED, which the fan-out does not cancel, so a stop engaged during a rerun does not halt the remaining turns of that one step.
- A stop engaged between the tick's check and the run insert lets that one run be created; the gate refuses it before its first step (or the fan-out cancels it).
- The once-per-latch push rule reads `activity_log` without a lock: two deliveries, or a delegation and another tool call of the same turn, refused at the same instant could both report and push. The push follows the audit row, so if that write fails there is no push.
- A dedicated table with row locks would replace the activity-log ledger if retention ever prunes `activity_log`; no pruning exists today.
- Tenant scope is a deliberate tenant-ADMIN emergency control: it cancels runs in every company, including ones the admin is not a member of, and returns their run ids.
- Phone, desktop and CLI surfaces do not call these routes yet.
