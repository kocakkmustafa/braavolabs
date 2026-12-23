# Pause and resume of a Make scenario (ENT-10)

`MAKE_RUN_AUTHORITY` gives Make the pinned approval that n8n has under `N8N_RUN_AUTHORITY`. Same code, no second
mechanism. It is OFF by default; only the literal `true` is ON. ON or OFF, `TRIGGER` keeps its own
approval, and `RETRY` / `STOP` of one execution remain n8n only.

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
- A pinned approval is given in the desktop app, which shows and returns what was pinned. The web page and the phone do
  not send it yet, for n8n and for Make: there an approval is refused with 409 and stays open, and the web page's
  sentence "already decided or changed" is misleading.
- After an unknown outcome the same action on the same scenario is refused for the rest of that run, also with a fresh
  approval; the fresh approval is not spent. After a clear answer it may be asked again (with `RUN_TASK_EFFECTS` ON not
  after a success: then each action on a scenario runs once per run). Another run can ask again, and
  only a new decision of a person lets it through: look in Make before approving.
- The direct route (`POST /external-connections/:id/control`) refuses `PAUSE` and `RESUME` with 403.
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

## If the queue is away after a decision
The decision stands and its answer does not wait for the queue longer than 2.5 seconds (if Make was silent for its 12
seconds too, the desktop may reach its own limit of 15 and say "offline"; the decision is saved all the same); the run is continued by the approval resume sweeper
(every minute, for decisions of the last 24 hours) with the same job id, so it is not continued twice. The mark is
`details.resume` on the `approval.approved` / `approval.rejected` activity row: `open`, then `queued`,
`not_waiting` (another approval holds the run) or `continued_otherwise` (resume, takeover or review came first). If the
process died between the decision and the request, the control is not sent later; the agent has to ask again.


## What Make documents
- `POST /scenarios/{id}/start` activates the scenario, and also runs it when it is scheduled at regular intervals.
  `POST /scenarios/{id}/stop` deactivates it and stops it if it is running. Both need the scope `scenarios:write` and
  answer `{ "scenario": { "id", "isActive" } }`.
  Source: <https://developers.make.com/api-documentation/api-reference/scenarios>
- Error codes, among them 424 "Connection action timed out", and 429 for the rate limit.
  Sources: <https://developers.make.com/api-documentation/troubleshooting/http-status-codes>,
  <https://developers.make.com/api-documentation/getting-started/rate-limiting>

Because `start` may run the scenario at once, an approved Make `RESUME` is shown as not reversible while the switch is ON.

## Not confirmed
Read from the public pages only; no Make account was used.
- The answer to `start` on an active scenario, or to `stop` on an inactive one, is not documented. A 200 with the
  requested state counts as executed, a 4xx as failed, anything else as unknown.
- Whether `isActive` can still show the old state directly after the call. If it does, the result is "unknown", never "executed".

## Turning it on and back
1. The switch must be passed to the api and the worker with the same value. `ENV/compose.prod.yaml` passes it to both, default OFF.
2. Try it on one test scenario: pause, look in Make, resume, look in Make. Then a stop of the run before the approval.
3. Back: unset it. Open pinned approvals are then refused and expire; nothing has to be migrated.
