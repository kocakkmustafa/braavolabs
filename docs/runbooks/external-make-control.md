# Pause and resume of a Make scenario (ENT-10)

`MAKE_RUN_AUTHORITY` gives Make the pinned approval that n8n has under `N8N_RUN_AUTHORITY`. Same code, no second
mechanism. It is OFF by default; only the literal `true` is ON. ON or OFF, `TRIGGER` keeps its own
approval. `RETRY` and `STOP` of one execution exist for n8n with `EXTERNAL_RETRY_STOP`, and for Make only when
`EXTERNAL_RETRY_STOP` and `MAKE_RUN_AUTHORITY` are both ON (section "Retry and stop of one execution").

## With the switch ON
- An agent may ask for `PAUSE` or `RESUME` only from a manually started run whose recorded starter is still an owner or
  administrator with access to the workspace, and only for the scenario of that connection.
- The approval is valid for five minutes, for the starter only, and pins the connection version, the run, its step and
  the starter. A change to any of them, a stop or a restart refuses it before anything is sent.
- The approval is spent in one transaction that locks the approval and then the run (the same order as a decision and a
  stop). A stop committed before it prevents the request. A stop committed after it cannot recall a request that is
  already leaving: its answer and its `run.stop` activity row then hold `alreadySent` (approval, action, target; spent in
  the last 60 seconds), and the web page says that it may already have been sent. The list does not say how the request
  ended; the run's own message does. Other ways to stop a run (scope stop, risk stops) do not list it.
- A pinned approval is given in the desktop app or on the web pages, which return what was pinned. The phone does not
  send it yet: there an approval is refused with 409 and stays open. A refusal has the code `CONTROL_REFUSED`
  (expired, changed, connection removed, or not this person's to approve) or `RUN_NOT_READY` (the run does not wait yet
  or is moving: nothing was saved, the same decision can be sent again).
- After an unknown outcome the same action on the same scenario is refused for the rest of that run, also with a fresh
  approval; the fresh approval is not spent. After a clear answer it may be asked again (with `RUN_TASK_EFFECTS` ON not
  after a success: then each action on a scenario runs once per run). Another run can ask again, and
  only a new decision of a person lets it through: look in Make before approving.
- The direct route (`POST /external-connections/:id/control`) refuses `PAUSE` and `RESUME` with 403, unless a person
  confirms their own review (section "A person's own control").
- An approval requested before the switch was turned ON is refused; the agent has to ask again.

## What the run is told
| Case | Result | Sent again? |
|---|---|---|
| Make answers 200 and `scenario.isActive` is the requested state | executed | no |
| Make answers with a 4xx other than 408 or 424 | failed | no; needs a new approval |
| The request never reached Make (name or connection refused) | was not run | no; needs a new approval |
| Time-out, dropped connection, 408, 424, 5xx, a connection lost after a redirect, or a 200 without that state | outcome unknown; check Make first | no; refused for the rest of the run |

These words, the `outcome` in the audit row and the error codes are the same for every platform (n8n, Make, Zapier,
generic) and do not depend on a switch: reading a time-out as "failed" was a fault. A webhook that answers anything but
2xx is also "unknown", because the workflow behind it may have done part of its work.

## Retry and stop of one execution (OTO-03)
Same pinned approval, for n8n and Make; what stands above holds, with these differences:
- The approval is bound to the mirrored execution (`external_runs`), its state (`FAILED` for a retry, `RUNNING` for a
  stop), the policy revision and, for a retry and every Make action, the workflow the execution belongs to
  (`external_runs.workflow_id`, written by the poll and never changed by the database afterwards). Rows from before that
  column get the id with the next poll that still lists them; until then a retry is refused.
- Before anything is sent, the platform is asked for the execution itself. Another workflow, a state other than failed
  (stop: running), an earlier retry with success (n8n), or no answer: nothing is sent. The decision itself still answers
  200, and the run's own message says "was not run" with the reason. That approval is decided, so the agent must ask again.
- A retry that succeeded or whose outcome is unknown is never sent again for that execution over the same connection, in no
  run of the workspace. Two limits: the record of an agent's retry goes when its run or pipeline is deleted, and a platform
  connected twice has a record per connection. Then only the live check stands between, and Make reports no earlier retry.
  Only a clear refusal, or a request that never reached the platform, frees it.
- The two requests together may take up to 24 seconds, for an n8n retry with its two looks at the list up to 34; the
  desktop app waits 40.
- n8n answers a retry only when the repeated run has ended. When our time limit or a proxy ends the wait, the list of
  executions is read: a new execution that names this one in `retryOf` and is newer than all before counts
  as retried (also when somebody repeated it in n8n in the same seconds). Without one the outcome is unknown.
- An n8n execution carries no workflow name. With `EXTERNAL_RETRY_STOP` or `N8N_RUN_AUTHORITY` ON the poll takes the names from the list of
  workflows (kept in memory for up to an hour); archived workflows are not offered, and a waiting execution has no finish time.
- The n8n key needs the rights `execution:list`, `execution:read`, `execution:retry`, `execution:stop`, `workflow:list`,
  `workflow:activate` and `workflow:deactivate`. Without `workflow:list` executions have no name and no workflow can be chosen.
- n8n leaves running executions out of its plain list, so with the switch ON the poll also asks for `status=running`.
  An n8n that does not know this filter shows no running execution, and nothing can be stopped there.
- An execution stored as running that ends after 50 newer ones were listed is not read again: it keeps showing
  "running" and cannot be retried from here. A stop of it is refused by the live check. Retry it at the platform.
- n8n repeats with the workflow as it was when it failed (`loadWorkflow: false`). Make has no such choice: a replay uses
  the old data on the latest version of the scenario. The desktop app and the web pages say so on the card.
- A Make execution listed without an `id` of its own cannot be controlled. A Make warning counts as failed.
- A stop needs a written reason; the desktop app and the web pages ask for it. The phone cannot approve it yet.
- A successful stop of an execution that Make had not started yet (202) says so. A running module is allowed to finish
  (`force` is not sent).

## A person's own control (OTO-03, `EXTERNAL_PERSON_CONTROL`, api only)
OFF by default. ON, an owner or administrator can pause, resume, retry and stop without an agent, in two requests:
1. `POST /external-connections/:id/control/review` `{type, targetId}` answers 201 with `reviewId`, the platform, the label, the
   execution, `reasonRequired` and `expiresAt` (five minutes). Nothing is sent to the platform.
2. `POST /external-connections/:id/control` `{type, targetId, reviewId, reason?}` checks everything again (person, role,
   membership, active company, configuration version; for retry and stop also execution state and policy revision), spends the review once and sends one request.
- The switches of the platform still decide what exists: without `N8N_RUN_AUTHORITY`, `MAKE_RUN_AUTHORITY` or
  `EXTERNAL_RETRY_STOP` the action is not offered. With `MAKE_RUN_AUTHORITY` OFF a person's pause of Make stays one direct request.
- A 409 of the live check has no code and means that nothing was sent. The others: `CONTROL_REFUSED` (changed, nothing sent), `CONTROL_EXPIRED` (nothing sent), `CONTROL_ALREADY_SENT`.
- One execution is repeated once per connection (limits as above), by an agent's run or by a person, whoever comes first. A clear refusal, or
  a request that never reached the platform, frees a person's retry again.
- After an unclear outcome a person may review and send a pause, a resume or a stop again at once; the person sees that it is
  unclear and decides. A Make scenario that starts when it is switched on can then run twice.
- `controls` in the connection list and `actions` in the run list say what this person can do now; the page draws only these.
- Records: `external.control.review`, `external.control.sent` and `external.control.not_done` in the activity log, beside the
  usual row of the control itself.

## What an agent can find (`EXTERNAL_TARGET_LIST`, api and worker)
OFF by default. ON, an agent that holds `external_control` also has `list_external_automations`: the connections of its
company (and tenant-wide ones), their flows, and the 25 newest failed and running executions, with ids for `external_control`.
Pinned actions are named only while the person who started the run may control automations. The answer has no address and no
credential; addresses inside names are removed. It is no permission: every action still needs its approval.
Nobody gives it to an agent by name, and a step with named reviewers does not get it.
At most 50 connections and 200 flows are listed; `truncated` says when there are more.

## Reading executions (with every switch OFF too)
- Make's numeric status 2 (warning) and 3 (error) are now "failed"; they stood as "pending" before. Rows of type `modify`
  (changes of the scenario) are no longer stored as executions.
- A platform that was reset may give a known number to an execution of another workflow. That row is left as it is and
  a server log line says so; the other executions of the poll are stored.

## If the queue is away after a decision
The decision stands and its answer does not wait for the queue longer than 2.5 seconds (if Make was silent for its 12
seconds twice, the answer may take close to 27; the desktop waits 40, and the decision is saved even if it says "offline"); the run is continued by the approval resume sweeper
(every minute, for decisions of the last 24 hours) with the same job id, so it is not continued twice. The mark is
`details.resume` on the `approval.approved` / `approval.rejected` activity row: `open`, then `queued`,
`not_waiting` (another approval holds the run) or `continued_otherwise` (resume, takeover or review came first). If the
process died between the decision and the request, the control is not sent later; the agent has to ask again.


## What Make documents
- `POST /scenarios/{id}/start` activates the scenario, and also runs it when it is scheduled at regular intervals.
  `POST /scenarios/{id}/stop` deactivates it and stops it if it is running. Both need the scope `scenarios:write` and
  answer `{ "scenario": { "id", "isActive" } }`.
  Source: <https://developers.make.com/api-documentation/api-reference/scenarios>
- `POST /scenarios/{id}/executions/{executionId}/replay` (202, a new execution; the scenario must be active) and
  `.../stop` (200, 202 not started yet, 404, 410 already finished), both with the scope `scenarios:run`, and
  `GET /scenarios/{id}/executions/{executionId}` with the states RUNNING, SUCCESS, WARNING, ERROR and PAUSED.
  Source: <https://developers.make.com/api-documentation/api-reference/scenarios/logs>
- Error codes, among them 424 "Connection action timed out", and 429 for the rate limit.
  Sources: <https://developers.make.com/api-documentation/troubleshooting/http-status-codes>,
  <https://developers.make.com/api-documentation/getting-started/rate-limiting>

Because `start` may run the scenario at once, an approved Make `RESUME` is shown as not reversible while the switch is ON.

## Not confirmed
Read from the public pages only; no Make account was used.
- The answer to `start` on an active scenario, or to `stop` on an inactive one, is not documented. A 200 with the
  requested state counts as executed, a 4xx as failed, anything else as unknown.
- Whether `isActive` can still show the old state directly after the call. If it does, the result is "unknown", never "executed".

- The states an execution shows after a stop, and full example answers of the execution calls.
- Whether every n8n version accepts `status=running`. n8n 3.6.8 does (a local test instance, 2026-12-27); older ones were not tried.
- n8n: what `retry` does without `loadWorkflow` is not documented, so it is always sent.

## Turning it on and back
1. The switch must be passed to the api and the worker with the same value. `ENV/compose.prod.yaml` passes it to both, default OFF.
2. Try it on one test scenario: pause, look in Make, resume, look in Make. Then a stop of the run before the approval.
3. For retry and stop also set `EXTERNAL_RETRY_STOP` on both and give the Make key the scope `scenarios:run`. Try a
   retry of a failed test execution and a stop of a long one.
4. Back: unset it. Open pinned approvals are then refused and expire; nothing has to be migrated.
