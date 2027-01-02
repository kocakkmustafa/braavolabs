# A second model reads the finished step (`SECOND_MODEL_READ`, default OFF)

A workflow step or an agent may name a second model. When the step is done, that model gets the task and the result and
answers `ok` or `risky` with a reason. The answer stands beside the step. It is an opinion: it proves nothing, approves
nothing, and no gate, approval, memory or milestone reads it.

## The choice

- Step: `config.reviewModel`, `config.reviewWait`. Agent: `modelModeConfig.reviewModel`, `modelModeConfig.reviewWait`. The
  step's choice goes before the agent's as a whole, so `reviewWait` of the agent does not hold for a step that names a model.
- Saving refuses (422) `review_model_same` (the model does the work itself, also under another name or date),
  `review_model_not_served` (no link of the tenant serves it), `review_model_invalid`, `review_model_step` (a step with
  reviewers, on a computer, or of a manager) and `review_model_not_allowed` (the team's rules). With `AGENT_MODEL_AUTHORITY`
  a new choice needs the role of every model choice (403 `MODEL_CHANGE_FORBIDDEN`).
- Only a change is judged: an agent whose models stay as they are, and a step that names the same model for the same agent, can
  be edited whatever became of the providers since then. The reading itself never lets an author read (`same_model`).
- A client that does not know the two agent fields leaves them as they are, also when it clears all settings with `null`;
  `reviewModel: null` takes them away.
- The provider: a link that is set to exactly this model, else the cloud provider that has it. The customer's own server gets a
  name it is not set to only when no cloud provider has that model.
- `GET /companies/:id/second-readers` lists the models that can be chosen: `{ models: [{ model, provider, priced }] }`.
- The model that does the work is told nothing about a reader.

## The reading

It is one more paid call of the step, made before the step is closed: no tools, no pictures, no memory, one turn, at most
2048 tokens of output. It goes through the same loop as every call of the step, so the team's rules, every stop, the
customer's limits, holds and receipts apply, and its cost is part of the step and of the run. What is left of the step's
and the run's cap is compared with the most the call can cost BEFORE it is sent.

The result stands between markers with a random id and is declared to be material. The answer counts only as one JSON object
with exactly `verdict` and `reason`; everything else is "not read". So a text in the result can at most lead to a wrong
opinion, never to an action.

Before the send the step notes which result it sends (a hash). A worker that goes on with the same result does not pay a
second time: the step says `interrupted`. Another result of the same step, as after a repeat, is read again.

| `code` of `not_read` | Cause |
| --- | --- |
| `no_room` | the cap of the step or the run, or a limit, has no room for the call |
| `price_unknown` | a limit holds and the model has no known price |
| `not_allowed` | the team's rules, a limit approved for the run that is not guaranteed any more, a run on a member's own key, a step with signed inputs |
| `no_model` | no link serves the model any more |
| `same_model` | the model wrote a part of the result, also before a pause or a handover: the saved turns keep their authors (`wroteBy`) |
| `stays_local` | a model on the customer's own machine wrote it or a part of it, and the reader is not on that machine |
| `no_text`, `too_long` | nothing to read, or more than 120 000 characters |
| `run_stopped` | the run was paused or stopped before the call |
| `no_answer`, `unreadable` | the call failed, or its answer had another form |
| `interrupted` | the reading was cut off |
| `delegated` | a manager gave the task to the agent; such results are not read yet |

Files that the step made with its tools are not opened: the reader sees the text of the result only.

## "Wait for me"

With `reviewWait` a `risky` is stored with a mark, `hold`, in the same write that closes the step. That mark is the only thing that
says whether the run has to wait; no status, log entry or memory of a worker does.

- **Asked** at one place, before every stage and before the end of the run (`holdForReader`): while a finished step of an earlier
  stage has the mark, the run is paused (`run.second_read_wait`) and nothing of the next stage starts. It makes no difference how
  the run came to work again: an answer, a permission or a signature that another step asked for, one that runs out, another
  model (`/continue`, or yes to the offer), a sweeper, a job that is delivered twice, a retry after a failure.
- **Ended** by one thing only: a person presses resume or retry on the paused run. The mark goes in the transaction that starts the
  run, and comes back if the queue does not take it. A resume from another status (a run that waits for an answer) ends nothing,
  because such a run does not yet say that it waits for this.

The steps beside the one that was read finish all their turns first, as they do not build on its result. The ordinary stop ends the
run. A schedule starts no second run beside one that waits (`waiting_second_read`). A repeat of one step does not pause the run by
itself; what comes after that step waits. A result that was rolled back holds nothing.

## What the clients get

`GET /runs/:id`, and only while the switch is on:

- step field `secondRead`: `{ state: "ok" | "risky", model, reason, costUsd }` or
  `{ state: "not_read", model, code, costUsd? }`. Absent: nobody was named. `costUsd` is already part of the step's cost.
- run field `secondRead`: `{ ok, risky, notRead, waits }`, absent when no step has one. `waits`: the run is paused because of it.

`GET /pipelines/:id` and `GET /companies/:id` carry `secondRead: true`: the server takes the choice. A client shows an
unknown `state` not at all and an unknown `code` with its general text, and never draws a verdict like a proof or an approval.
