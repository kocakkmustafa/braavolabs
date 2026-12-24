# A run for one named computer (KOD-02, MOB-06)

A person starts a pipeline from the phone and says on which of their own computers it runs. Nothing here gives authority to act: the
computer still claims the step, the server dispatches one effect, and the effect is released only after the phone's execution grant for
exactly that effect and that computer is consumed (`execution-grant.md`).

Switch: `COMPUTER_TARGET`, OFF. It counts only together with `EXECUTOR_CONTRACT` (and `RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS`),
`WORK_SESSIONS` and `EXECUTION_GRANTS`. While it is off every route below answers 404 and no answer carries a new field.
Turn it on only after every API and worker process runs a release that has it: an older worker does not know that such a run must never
do work on the server. Turning it off stops new launches; a run already started for a computer stays bound to it.

## Routes

| Method and path | Body | Answer |
|---|---|---|
| `GET /api/v1/executor/v1/computers` | none | `200 {computers:[{computerId, name, app, enrolledAt, revoked:false}], truncated}`: the caller's own computers that are not revoked, newest first, at most 100. `name` and `app` are null until set. Nobody sees another person's computer, not even an admin |
| `PATCH /api/v1/executor/v1/computers/:computerId` | `{name}`, 1 to 64 characters or null | `200` the same row; anything else `409 {"error":"refused"}`. Refused: control, direction and invisible characters, a name without a letter or digit, a revoked or foreign computer, a caller who is not a verified owner or admin |
| `POST /api/v1/pipelines/:id/run-on-computer` | `{targetComputerId, workHash, budget?, costConsent?, workSessionId?}` | `201` the run with `targetComputerId` and `jobId` |
| `GET /api/v1/pipelines/:id` | none | also `computerTask: true` or `false`, and `computerWork: {text, hash}` or null: the stored work as the person reads it before the launch. `text` is JSON in which characters that no screen shows, that reorder text or that look like an ordinary space are escapes; `hash` is its SHA-256 |
| `GET /api/v1/runs/:id` | none | also `targetComputerId`, for the run's owner only |

The launch has its own URL, so an older server answers 404 instead of dropping the target and running the pipeline anywhere.
`POST /pipelines/:id/run` with a `targetComputerId` is refused with 409 for the same reason, whatever the switch says.

Refusals of the launch (`code`): `COMPUTER_REQUIRED` 400, `COMPUTER_TASK_INPUT` 400 (the body carried an `input`), `COMPUTER_TASK_REQUIRED`
409, `COMPUTER_TASK_CHANGED` 409 (`workHash` is missing or is not the hash of the work as it is now; checked again under the lock of the
pipeline row, so a change by a colleague between reading and starting is never run), `COMPANY_NOT_ACTIVE` 409 (a paused or archived company is refused earlier, 409 without a code; one paused during the launch answers `COMPUTER_TASK_CHANGED`), `COMPUTER_UNAVAILABLE` 409 (revoked, foreign and unknown are one answer), `COMPUTER_OWNER_REQUIRED` 403.
While the switch is on, nothing else starts such a pipeline: `/run` and a paired review answer 409 `COMPUTER_REQUIRED`, a schedule skips the
tick (`computer_task` in the activity log) and a webhook skips the pipeline. None of them takes a quota unit.
Budget, cost consent, quota and playbook rules are those of `/run`. A refused launch writes nothing and takes no quota unit.

## What a computer task is

The marker is the pipeline itself, checked by the server at the launch: `SEQUENTIAL`, exactly one step, that step has
`config.executionHost: "computer"` and `config.input`, an object with a `kind` (for example `computer.remote-exec`, which the CLI host
carries out). `config.input` becomes the run's input, so the work is what the pipeline's author stored; the phone sends none. More than one
step is refused because a second step would get the first one's settlement as its input, which no host accepts. A supervised effect
(`computer.effect`: click, text, keys, scroll) is refused: it is bound to one picture or one moment and cannot be stored. The server
does not know every kind; a host refuses one it does not know.

The one place that writes such a pipeline for a command is `POST /pipelines/code-jobs` (`code-job.md`).

## What holds the run on its computer

1. The launch locks the credential and the owner's row in the transaction that writes the run, and opens a work session of the owner in
   the same transaction (or joins the one named by `workSessionId`): without an open session no computer is offered the step. The session
   stays open after the run, so that a retry works; it covers only the runs that joined it.
2. The database checks the target at the insert and never lets it change (`guard_run_target`), and refuses an assignment to any other
   computer (`guard_assignment_target`). The claim of another computer is a plain 409.
3. The worker refuses a run with a target whose pipeline is no longer a step for a computer, before any step; `executeStep` refuses it
   again for a retry of one step. Both ignore the switch.
4. The owner of such a run cannot be changed, and only the owner may resume or retry it, hand it off or continue it (409 `RUN_HAS_COMPUTER`): it would
   come back to that person's computer. A takeover approved by somebody else does not start it either: the run stays failed.

There is no grant before the launch. A grant names one dispatched effect, its hash and its computer; none of these exist yet, and a yes to
less would be a yes to something the person did not see. The launch chooses the place, the grant after the dispatch allows the act.

## Known limits

- The launch has no idempotency key, like `/run`. When the answer is lost the client must say that a run may exist, and never send again by itself.
- The launch does not ask whether the computer is on. If no computer claims the step within `EXECUTOR_CLAIM_WAIT_MS` (two minutes by default) the
  run fails and its quota unit is spent.
- `GET /offers` does not say that a run has a target, because the hosts read the offer strictly. A second computer of the same person shows the
  offer and gets 409 when it claims it. Hosts may later hide it.
- A computer enrolled before this release has no name and no `app`; the phone asks the person to name it before it can be chosen.
