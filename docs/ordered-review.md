# Ordered step reviews (EKP-08)

A pipeline step can name reviewers in its `orderedApprovers` config. They sign one after another, each with their own
enrolled phone key, and only then does the step run, once.

Flag: `ORDERED_REVIEW_GATE`, OFF by default; only the literal `true` turns it on. While it is OFF a step with
`orderedApprovers` is refused, in sequential and in hierarchical pipelines, and the routes answer 404. Set the same value on the API and the pipeline worker.
It needs `JOB_STATE_DUAL_WRITE=true`; without that, ordered steps are refused.

## Flow

1. The sequential run reaches the step. The step gate (`requireStepApproval`) parks the run as `WAITING_APPROVAL` /
   `NEEDS_APPROVAL`, writes `resume_cursor`, creates the `ordered_step_reviews` row and notifies the first reviewer.
2. The reviewer whose turn it is calls `GET /api/v1/pipelines/ordered-reviews/:runId?deviceId=&keyId=`. It returns the
   step, the definition of the agent that will run it and the exact fields to sign for each decision.
3. That reviewer calls `POST /api/v1/pipelines/ordered-reviews/:runId/decide` with
   `{ stepIndex, position, challenge, decision, envelope }`. The signature is checked against their live key.
4. A rejection cancels the run. The last approval resumes and re-enqueues it, unless another approval is still open.
5. The re-enqueued run rechecks the plan, requester, members, roles, deadline and the copies of the step and the agent
   it is about to execute, appends `consumedAt` to the review and runs the step.

Reviews are signed against the run deadline. A run without one gets 24 hours when the review is issued; that deadline is
removed when the review is spent. Activity actions: `orderedReview.selected`, `.APPROVED`, `.REJECTED`, `.consumed`,
`.expired`, `.steeringSetAside`.

## What the signatures cover

`actionHash` is the SHA-256 of the whole plan and of the agent that will run the step: its id, name, role, prompt, tool list,
model, token limit, autonomy and model mode. It is computed on the server; the signed envelope only carries it, so the
phone contract did not change. A change to any of these voids the signatures: the review can no longer be read, signed or
spent, and the run needs a new start. An agent edited after its signed step has ended does not affect the run.

A step with named reviewers never runs on a handoff's provider, model or transcript: a handoff claimed for it makes the
review unusable, and one claimed later is ignored by the step.

Not covered:

- the input the run was started with, and the output of earlier steps: the reviewer does not see them. No route edits the
  input, and a change of an earlier step after the review was issued is refused;
- what a tool named in the list does (a connector can change its own tool);
- company-wide model settings: they apply when the agent has no model or one that does not fit the provider in use, and
  provider failover can switch the model during the step.

## Limits

- Sequential pipelines only, with a unique `order` per step (so no parallel groups). A manager cannot stop at a named
  step, so a hierarchical pipeline with such a step is refused before anything runs, with the flag ON or OFF; with the flag
  ON also a run that already holds a review and was switched to a manager. The run needs a person who started
  it: scheduled and webhook runs are refused.
- A review is good for one execution. If the step stops after the review was spent (crash, pause, handoff, a tool
  approval inside the step), re-entry is refused and a new run is needed.
- A review that lapses while the run waits at it, signed or not, is closed by the hourly approval expiry cron: the run becomes
  CANCELLED and the step never starts. If another approval also holds a signed run, that approval's own expiry ends it. A lapsed review of a paused run is refused when that run is resumed. `/stop` works at any time.
- Once a run holds a review its plan is frozen: after an edit every further step of that run is refused. Changing the
  requester or a reviewer's membership or role also makes an open review unusable. Start a new run.
- A step that has any earlier attempt in the run (for example one parked on a tool approval before reviewers were added) cannot
  be reviewed: that attempt was not signed. Start a new run.
- Rolling back, rerunning or editing an earlier step after the review was issued makes the review unusable.
- Messages (steer, chat, answers to an agent's question) queued before the signed step starts are set aside (`orderedReview.steeringSetAside`).
  From then until the step has completed (rolling it back later does not bring the refusal back), steer, chat and answers are refused with 409 `signed_step_running` and nothing is
  stored. They are refused, not held: the sender learns at once that nobody will read the message, and nothing waits for a
  step that may never come. A question the signed step itself asks takes no answer while the step is open; if the step waits for it, stop the run and start a new one. Both sides take the run row lock, so no message falls between them. Results the server itself
  writes for the agent (an approved external control, a denied sandbox escape) still reach it.
- With the flag ON `/steps/:id/rerun` keeps the config of every step of such a plan, so an ordinary step can be rerun in a
  run that holds a review. Rerunning an ordered step of a paused or finished run runs nothing; the answer names the run's status, or says the review is unavailable when the plan or the agent was edited since.
- The freeze starts when the review is issued. Before that, whoever may edit the pipeline can still remove the reviewers.
- Turning the flag OFF also turns the plan freeze off. Stop runs that wait on a review first.
- An open handoff of the run (`/handoff` without `/continue`) stops the agent before its first model call, so signatures
  spent then are wasted and a new run is needed. Nothing runs unsigned.
- `/pause` then `/resume` during the signed step, with more than one worker slot, starts a second job that is refused
  and marks the run FAILED while the first still finishes the step. The step does not run twice.
- No phone or web screen uses the two routes yet.
