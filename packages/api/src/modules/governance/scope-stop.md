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

Agent reach is a superset of the executor matcher: exact role or name, case-insensitive name, loose prefix/contains, an executed step on the agent, the manager agent, and every HIERARCHICAL run of the agent's company (its manager may delegate to any agent).

## State

Append-only rows in `activity_log` (the pattern of `governance.hard_stop` and the paid-spend record). An engage row is active until a release row of the same scope and matching action names its id. No row ordering is used, so concurrent engage and release cannot race: a release releases exactly what it saw; an engage committed alongside stays active.

## Not covered (remaining gap)

- HIERARCHICAL runs: the gate runs only before each delegation. The manager's own model turns and its non-delegate tools are not gated, either at start or at turn boundaries (needs a check before `runAgentLoop` in `pipeline/runner.ts` dispatchManager or `pipeline/hierarchical-runner.ts`; both files belong to other writers today).
- `POST /runs/steps/:id/rerun` calls `executeStep` without the gate (`run/router.ts`, another writer's file today); an external executor is not gated either.
- Scheduled ticks during a global Stop still create runs that the gate then fails; enough of them can trip the scheduled-failure pause, which release does not undo.
- The work already in flight inside one step finishes that step (same as single-run Stop); the halt happens at the next check.
- A dedicated table with row locks would replace the activity-log ledger if retention ever prunes `activity_log`; no pruning exists today.
- Tenant scope is a deliberate tenant-ADMIN emergency control: it cancels runs in every company, including ones the admin is not a member of, and returns their run ids.
- Each refused run sends the usual "Risk halted a run" push, and ledger rows show in the governance activity views; one push per latch is not done yet.
- Phone, desktop and CLI surfaces do not call these routes yet.
