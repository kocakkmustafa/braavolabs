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
- `GET /scope-stop`: active latches the caller may see (tenant latch, own companies, their agents), each with the name of its target and of the person who engaged it (`targetName`, `engagedByName`; null when there is none).

## Enforcement

`runGovernanceChecks` checks the latch first, before every order group of the sequential runner and before every delegation of the hierarchical runner, so a run that starts, resumes or is approved after the fan-out is failed by the runner before its next step (result `hard_stop`, audited as `governance.scope_stop` and pushed). The refusal is not a per-run hard-stop record, so after release a retried run passes again. An unreadable ledger refuses the run (fail closed) the same way, without a lasting mark.

Outside `runGovernanceChecks` the same latch is checked by:

- **Hierarchical loops** (`pipeline/hierarchical-runner.ts`): before the manager starts and before every model turn and tool call of the manager and its workers. The first refusal is final for that delivery: the run is FAILED with the stop as its reason, even if the manager still answers. A refused worker's step stays PENDING, so a saved checkpoint is kept and it does not count toward the loop stop (without a checkpoint a retry uses a new row and this one stays PENDING as the record). A run the fan-out already cancelled is parked by the normal turn-boundary check instead.
- **Work in flight of a sequential step** (`pipeline/executor.ts`): before every model turn, model dispatch and tool call. A run still RUNNING ends FAILED with the stop as its reason; a run the fan-out already cancelled is parked at that call instead of finishing its turn. A step still at work in a run that is already over (for example after a hard stop of that run) ends FAILED too; the run keeps its own end and reason.
- **Step rerun** (`POST /runs/steps/:id/rerun`): 409 `scope_stop_engaged` before anything is written, and the same check as above while it works, whatever state its run has (it is usually over, so no fan-out reaches it): the attempt ends FAILED and the step row gets its own state back. Audited with the step (and the user for the 409), not pushed (the caller has the answer). A rerun that works on with `RUN_TASK_EFFECTS` or `RUN_TOOL_LOOP` on is stopped by the same check.
- **Computer executor** (`run/executor-dispatch.ts`, `run/executor-worker.ts`): no offer, no claim, no dispatch, no released effect and no question to the phone. The waiting step ends like a sequential step. Refused requests of a computer repeat, so they are not audited one by one; the step's own refusal is. What a computer already received is still settled and reported.
- **Scheduled ticks** (`processScheduledTick`): no run is created and no quota is claimed, so a stop cannot trip the scheduled-failure pause. Logged as `pipeline.schedule.skip` with reason `scope_stop`; one row per refused tick (best effort, like every tick skip); the slot stays consumed (no catch-up after release).

- **Calls outside a run** (`governance/stopped-work.ts`): asked in the shared model function, so every caller without a gate of its own is covered; also before each paid search round of a research, and before image and speech. Answer 409 `SCOPE_STOPPED`; a research, or a comparison without any answer yet, that works in the background ends FAILED with the stop as its reason and keeps its cost. Answers already paid for are kept: a comparison stopped before its synthesis ends COMPLETED without one and names the stop (`synthesizerError`), and a finished research stands without the optional comparison. A refused call has cost nothing, unless an earlier try of it had already left (`afterSend`): then a conversation's or an evaluation's cost stays open, and a research or comparison records only the cost it knows. A cascade stopped at its second model answers 409 without the first, already paid answer.

A failed read is retried once, then refused. Every refused run or rerun is audited; the push goes out once per run and latch, so a retry under the same latch stays silent. The oldest active latch of a scope is the one named, so a Stop pressed twice pushes once. The push goes to the whole team and names no agent. Refusals of one run at the same instant wait for each other (a transaction advisory lock around the comparison and the audit row), so they push once too. A refusal without a latch (unreadable ledger) always pushes.

Agent reach is a superset of the executor matcher: exact role or name, case-insensitive name, loose prefix/contains, an executed step on the agent, the manager agent, and every HIERARCHICAL run of the agent's company (its manager may delegate to any agent).

## State

Append-only rows in `activity_log` (the pattern of `governance.hard_stop` and the paid-spend record). An engage row is active until a release row of the same scope and matching action names its id. What is active does not depend on row order (the order only decides which latch is named), so concurrent engage and release cannot race: a release releases exactly what it saw; an engage committed alongside stays active.

## Clients

Desktop, phone and CLI (`braavo stop-all`) list, engage and release. They show what the server answers: a refusal as it is, an unreadable state as unknown (never as running normally), nothing at all while the server answers 404.

## Limits by design

- One request that was already sent (a model answer, a tool call, an effect a computer already received) is not recalled; its cost and result are recorded and the work ends at its next check.
- A run that waits for an approval or is paused and that the fan-out missed: a parallel step still at work ends at its next model turn, only with EXACT_ACTION_APPROVAL on, where it continues from its checkpoint after the release and the approval (a paused run: the resume); the tool calls of the answer it already has still run. The approval stays open. With that switch off such a step works to its end, because it could only start over and repeat what it already did.
- An effect released to a computer just before a stop, which the computer has not fetched yet: it is no longer handed out. The step then waits for its settlement time and ends as "unknown", like every effect without an answer.
- Calls that belong to no run are asked once, before the call. The transport's own repeats inside one call (up to three, after 429 or 5xx) are not asked again, and a local command line loop is asked once before it starts.
- A Stop of one company refuses the calls that name it: agent composer, plan and pipeline drafts, run explanation, research and comparison, cascade, evaluation. A call that names no company (company builder, key test, image, speech, cascade without `companyId`) is refused only by a Stop of the tenant.
- Not covered: embeddings for memory search, outbound voice, and the server's own scheduled benchmark (no tenant).
- A stop engaged between the tick's check and the run insert lets that one run be created; the gate refuses it before its first step (or the fan-out cancels it).
- If the report cannot be compared with earlier ones (database error), it is written and pushed without the comparison: a second push is preferred to none. If the audit row cannot be written there is no push.
- Buttons a person presses on a connected automation (n8n, Make, Zapier, webhook) are that person's own act and are not refused by a stop; an agent's call to them is.
- A dedicated table with row locks would replace the activity-log ledger if retention ever prunes `activity_log`; no pruning exists today.
- Tenant scope is a deliberate tenant-ADMIN emergency control: it cancels runs in every company, including ones the admin is not a member of, and returns their run ids.
