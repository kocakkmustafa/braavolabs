# Ordered step reviews (EKP-08)

A pipeline step can name reviewers in its `orderedApprovers` config. They sign one after another, each with their own
enrolled phone key, and only then does the step run, once.

Flag: `ORDERED_REVIEW_GATE`, OFF by default; only the literal `true` turns it on. While it is OFF a step with
`orderedApprovers` is refused, in sequential and in hierarchical pipelines, and the routes answer 404. Set the same value on
the API, the pipeline worker and the web server (its pages answer 404 without it). The phone app has its own build switch,
`EXPO_PUBLIC_ORDERED_REVIEWS=1`. The API needs `JOB_STATE_DUAL_WRITE=true`; without that, ordered steps are refused.

## Choosing the reviewers

With the flag ON the step editor of the web page offers them (`stepReviewers` in `GET /pipelines/:id`). `GET /pipelines/:id/reviewers`
answers `{ candidates, lost }`: the members of the company who may approve now and have a confirmed address, and the people
chosen earlier who may not any more. Creating a pipeline, saving its steps and restoring an older version refuse (422)
- `reviewers_invalid`: not one to 32 different people, or a pipeline with a manager;
- `reviewer_not_allowed`: somebody who may not approve in this company. Saving steps refuses this only in a list that is new or
  changed: a reviewer who lost the right later is shown as lost and does not block other edits. The old list counts once for
  each step that had it, so it cannot be copied, and it does not count when the change makes the pipeline start by itself;
- `reviewer_is_requester`: a scheduled, webhook or event pipeline that is switched on would answer to the person who saves it.
  Installing a webhook template, declaring its events and allowing a sender are checked in the same way;
- `reviewer_requester_unconfirmed` (only a start by hand): the person who starts it has no confirmed address of their own.
`GET /pipelines/:id` also gives `stepsRevision`. The editor sends it back with the steps; if they were changed since, the answer
is 409 `pipeline_steps_changed`, also for two saves at one moment, so that an older copy does not remove reviewers. A client that does not send it saves as before.
An import cannot name reviewers (`reviewers_invalid`), because its ids mean nobody here. A paired review of such a step is refused (409).
Starting a run by hand checks all of it before anything is paid for, with the person who starts it as the requester; a
person who named themselves in such a pipeline therefore cannot start it. A run that
starts by itself is checked at the step only. None of this gives a right: the step checks everybody again, as below.

## Flow

1. The run reaches the step. The step gate (`requireStepApproval`) parks the run as `WAITING_APPROVAL` / `NEEDS_APPROVAL`,
   writes `resume_cursor`, creates the `ordered_step_reviews` row and notifies the first reviewer.
2. The reviewer whose turn it is calls `GET /api/v1/pipelines/ordered-reviews/:runId?deviceId=&keyId=`. It returns the card
   (everything the signature covers, see below), the exact fields to sign for each decision and the text the signed hash
   is made of (`signedText`).
3. That reviewer calls `POST /api/v1/pipelines/ordered-reviews/:runId/decide` with
   `{ stepIndex, position, challenge, decision, envelope }`. The signature is checked against their live key.
4. A rejection cancels the run. The last approval resumes and re-enqueues it, unless another approval is still open.
5. The re-enqueued run rechecks the plan, requester, members, roles, deadline and everything the step is about to work with,
   appends `consumedAt` to the review and runs the step.

To read without a key: `GET /ordered-reviews` (open reviews the caller is named in or answers for) and
`GET /ordered-reviews/:runId/view` (the card, who has signed, whether it is outdated). Only the named reviewers and the
requester get an answer; everybody else gets 404. The web pages `/ordered-reviews` and `/ordered-reviews/:runId` use these
two and cannot decide anything. The phone screens use all four.

Reviews are signed against the run deadline. A run without one gets 24 hours when the review is issued; that deadline is
removed when the review is spent. Activity actions: `orderedReview.selected`, `.APPROVED`, `.REJECTED`, `.consumed`,
`.expired`, `.attemptCut`, `.steeringSetAside`, `.resultSetAside`.

With the switch `APPROVALS_WAIT` (default OFF) a review of a run without a deadline of its own waits until its reviewers
decide. `expiresAt` in the list and in `/view` is then `null`. Whoever's turn it is gets a time to sign with each reading,
half an hour (`.timeGiven`); a signature that comes later is refused (409) and the review still waits. When every reviewer
has signed but another approval holds the run for more than a day, or the key of one of the signatures was withdrawn before
the step starts, the step is not started: its reviewers are asked again (`.askedAgain`). A run with its own deadline, and one of an archived company, ends as before.

## What the signatures cover

`actionHash` is a SHA-256 (`ordered-review.v4`, see "The signed text") of:

- the whole plan, and the agent that will run the step: its id, name, role, prompt, tool list, model, token limit, autonomy
  and model mode;
- what the step receives: its input (the run's input or the outputs of the steps right before it), the shared memory values
  it reads, and the company name;
- the models that may answer: the company's model settings and its providers in failover order, with their addresses;
- its connector tools: name, title, description, parameters and server of each (all of them are on the card);
- the run, the position of the step and the number of the attempt.

A value that the card hides, the full address of a provider and what identifies a connector enter it through an HMAC with the
server's `JWT_SECRET`, so nobody can test guesses of them against it. Rotating that secret therefore voids every open review
that has one of these, and a signed step of such a review that is parked cannot go on.

It is computed on the server; the signed envelope only carries it. A change to any of these voids the signatures: the review
can no longer be signed or spent, and the run needs a new start. While the step works, the agent loop refuses a model outside
the signed list and a connector tool that is no longer the signed one is not called. A signed step is not offered the
`computer_action` tool: it is no part of what was signed.

The card shows the same values with the redaction of the run view. A text longer than 20,000 characters is cut and marked
`cut`; its `sha256` is the digest of the whole value. A hidden value is marked `redacted` and has no digest (`sha256` null).
The card names the providers whose key is the owner's own. `changed` on a closed review means that the values shown now are
not the ones that were signed.

### The signed text

The card to sign has `signedText: { version: 4, text }`. `text` is JSON in one fixed form: no spaces, the keys of every object
sorted by their UTF-16 units, strings and numbers as `JSON.stringify` writes them. The hash is

    actionHash = "v1:" + hex(SHA-256(UTF-8("ordered-review.v4\n" + text)))

A client that shows a card and signs it can check, in this order:

1. The hash of `text`, computed as above, is the `actionHash` in the fields to sign.
2. `text`, parsed and written again in the fixed form, is the same text (no key twice, nothing else in it).
3. Every part is what the card shows. `runId`, `stepIndex`, `attempt`, `step`, `agent`, `companyName` and `inputFrom` are equal to
   those of the card. `input`, each of `memory` (same order, same `key`) and the `parameters` of each connector are
   `{ sha256 }` with the card's `sha256`, or, exactly where the card says `redacted`, `{ hmac, shown: { sha256 } }`, where
   `shown.sha256` is the digest of what the card shows of it. `models` has the card's fields; `ownerProviders` can also be `null`,
   where the card has an empty list. `connectors` have the card's `name`, `title`, `description` and `server`.

The digest of a value is the SHA-256 of its fixed form; for a text on the card that is not cut this is the form of the string
itself, or of the parsed JSON when the value was not a string.

What cannot be compared with the card: `planHash` (SHA-256 of `ordered-review.plan.v1\n` and the fixed form of the plan),
`memberInput` (whether a member of the workspace typed the input), and the `hmac` values: of a hidden value, of the full address
of a provider (`address`, `null` without one) and of a connector as a whole (`source`). Each `hmac` is made for its place in
this run, step and attempt, so equal values cannot be recognised elsewhere.

`signedText` is only in the card to sign, not in `/view`. It is `null` for a review that was issued before version 4
(`ordered-review.v3`): that one keeps its hash, can be signed and spent as before, and the next review of the step has the text.
A server from before version 4 does not send the field, and refuses a review that was issued with version 4: before going back
to such a release stop the runs that wait on a review. `packages/api/src/modules/pipeline/__tests__/ordered-review-v4.json` is a
card with its text and hash to test a client with.

Not covered: what a tool does on the other side, and what a model answers.

## Who answers for a run

A person who started the run is its requester. A scheduled or webhook run has none, so the last person who created or saved
its pipeline (also a save that changes only its name), installed its webhook template, declared its events or allowed a sender before the run was made is the
requester. That also holds for a scheduled run that works on somebody's computer; the owner of that computer cannot be a
reviewer either, and this is only found out at the step. Resuming a paused company counts like switching its pipelines on; a
reviewer named in one that starts by itself cannot do it.

Nor can somebody review a run in which they took part: who changed or restored the steps after the run was made (a save
without a change does not count), and, for a webhook run, who made the company's webhook secret (a template install, on any
pipeline) or gave out or set an intake or signature credential that was valid when the run was made or in the ten minutes
before. The run is refused at the step. For later runs let somebody else make a new secret, or choose other reviewers.

On no record, so not refused: whoever got a secret from somebody else, and a reviewer whose own account is an allowed sender.
Give neither to a reviewer. A reviewer may retry a run or send it a message (steer) and still review a later step; both stand
in the run's log with their name.

A run for which nobody is on record is refused. The requester can
never be one of the reviewers.

## Parallel steps

In a group of steps with the same `order` the steps without reviewers run first, side by side. The reviewed ones follow one at
a time, each with the input and the shared memory the group started with. Once one has failed nobody is asked to sign.

## Pause, crash and a second attempt

- A signed step that parks itself (a tool approval, a pause) goes on from its own checkpoint with the same signatures, if
  nothing they cover has changed. If something has, or the checkpoint cannot be read, the step fails. A `/pause` by a person
  leaves such a checkpoint only with `RUN_TOOL_LOOP=true`; without it the resumed step needs new signatures.
- A step that failed or whose worker died is never started again with spent signatures. The next resume issues a new review of
  the same step (`attempt` 2, 3, ...). Its card lists the tool calls of the earlier attempts, and grants left by them are
  used up. A worker counts as alive for 30 minutes after the step's last start.
- While another worker holds the step, a second job (`/pause` then `/resume` with more slots) waits up to 30 seconds for it: it
  takes over a finished result or goes on with a parked step, and otherwise stands down and writes nothing. A sweep every five
  minutes re-enqueues a signed step that nobody works on, also one whose last signature was given but whose job was lost; after the death of a worker that can take 35 minutes. If the step
  fails while the second job waits, no new signatures are asked for.
- A refusal in the moment in which the run is paused or stopped leaves the run in that state instead of failing it.

## Limits

- A pipeline made from a template comes without the reviewers of the original. Nothing says so; choose them again.
- A manager cannot stop at a named step, so a hierarchical pipeline with such a step is refused before anything runs, with
  the flag ON or OFF; with the flag ON also a run that already holds a review and was switched to a manager.
- A rejected or lapsed review is final. A review that lapses while the run waits or is paused is closed by the hourly
  approval expiry cron: the run becomes CANCELLED and the step never starts. A rejection and a lapse also close every other open
  approval and handoff of the run. `/stop` works at any time.
- Once a run holds a review its plan is frozen: after an edit every further step of that run is refused. Changing the
  requester or a reviewer's membership or role also makes an open review unusable. Start a new run.
- Rolling back, rerunning or editing an earlier step after the review was issued makes the review unusable.
- Messages (steer, chat, answers to an agent's question) queued before the signed step starts are set aside. From then until
  the step has completed, steer, chat and answers are refused with 409 `signed_step_running` and nothing is stored. They are
  refused, not held: the sender learns at once that nobody will read the message. Both sides take the run row lock, so no
  message falls between them. A result the server writes for the agent (an approved external control, a denied sandbox
  escape) reaches the signed step only if that step asked for it; external control is matched by the id of the step.
- A handoff cannot be opened while the step waits for signatures or runs (409); one that is open when the step is reached is
  cancelled before anyone signs. A step with named reviewers never runs on a handoff's provider, model or transcript.
- With the flag ON `/steps/:id/rerun` keeps the config of every step of such a plan, so an ordinary step can be rerun in a
  run that holds a review. Rerunning an ordered step of a paused or finished run runs nothing.
- The freeze starts when the review is issued. Before that, whoever may edit the pipeline can still remove the reviewers.
- Turning the flag OFF also turns the plan freeze off. Stop runs that wait on a review first.
