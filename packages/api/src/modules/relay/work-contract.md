# Shared work contract

One description of project, session, agent, connection, the computer that runs the work, and "limit reached", for server, web, phone, desktop and command line. **Definitions only:** no route, stream, table or client uses them, and the relay refuses every new type like any unknown one.

Source: `protocol.ts` (its copy in `@braavo/core` is byte-identical). Examples for every language: `packages/braavo-core/vectors/relay-contract.json`, section `work`; its constants hold every list of values and every border. The server's decisions are pure functions in `packages/braavo-core/src/work-rules.ts`, their tables are `work.rules`. What screens read is also in `packages/core/src/types/work.ts`.

## Values

- Ids: `^[A-Za-z0-9_-]{1,64}$`, sent exactly as they are. A computer id is a lowercase UUID (`../run/executor-contract.md`). `commandId`: 8 to 64 of the same characters.
- **`messageId`, `callId` and `cardId`**: 16 to 64 of them, made at random with at least 96 bits, never counted up. They are unique in a run across all its claims, also after the computer lost its memory of an earlier one.
- **Not known is `null`**, never 0 and never a missing field. Every field is present.
- Money: whole millionths of a US dollar. Time: milliseconds. Instants: ISO 8601 with seconds and `Z`; those of a computer are for display, its clock decides nothing.
- Free text (names, titles, labels, model names, `reasoning`, `summary`, `text`, `words`): outer white space is taken off first, then the length is counted in Unicode code points, not bytes. Refused: text that is empty or invisible then, NUL and other control characters (tab and line ends are allowed), half a surrogate pair, and the marks that turn the reading direction. U+2068 and U+2069 are allowed, Arabic sentences wrap values in them.
- Ids, hashes and the names of tools and calls are **not redacted**. Nobody may put text of a person or a model into them: a computer uses its own random ids and the registered name of the tool.
- Unknown fields are dropped. An unknown value of a list makes the message unreadable: a screen then shows "stopped" or "unknown", never "done".
- No message or record carries a key, a path or an address, or the input and output of a tool. The one exception is `run-claimed.work`: what a person wrote as the task stands there word for word.

## Limit reached

A stop (`WorkStop`) stands **beside** the state of a run, step or chat. It is not a state of its own, so released clients keep reading the states they know.

| Field | Says |
|---|---|
| `limit` | `turns`, `steps`, `retries`, `time`, `money`, `output` (the answer was cut), `context` (the conversation no longer fits the model) or `tokens` (all tokens of the work) |
| `scope`, `ownerId` | whose limit, and its id: this step, run or chat, or its agent, project, company or the account (the only one without an id). The last four limit money only, mostly by the month |
| `limitValue`, `used` | in the unit of the limit. `used` may be below: a call that could pass the limit is not started. Money with `used: null`: a price is not known |
| `kept` | finished steps and turns, whether a cut answer is stored, and `checkpointId`, the point to go on from (`null`: only a new start is possible) |

Allowed beside it: run `PAUSED`, `WAITING_APPROVAL`, `FAILED`; step `PENDING`, `FAILED`; chat `waiting`, `idle`, `ended`. Never a state that says finished, cancelled or running. When the work goes on, the stop is taken away.

The server's money limits (`../run/spend-stop.md`) have the same scopes, with two other names: `tenant` is `account`, `job` is `run`. Its `project` limit belongs to the pipeline of the run, so `ownerId` is that pipeline's id.

### Going on

A person's command, `continue`, names the checkpoint, the limit with its scope and owner, and `seenLimit`, the value the person saw. Nothing goes on by itself. The server answers with `work-answer`, in this order (`decideContinue`):

1. The stop is no longer this one (another checkpoint, limit, scope or owner, or the work goes on already): `not-newest`. So a late answer to the limit of a run never raises the limit of the company.
2. Every limit except money: `newLimit` is `null`, the same allowance once more: `accepted`.
3. Money with `newLimit`, the new total. **Who may raise it:** for step, run and chat whoever may run the work; for agent, project, company and account an administrator. Never an agent, and never a computer on its own. Otherwise `not-allowed`.
4. The limit is no longer `seenLimit`: `limit-changed` with the value now. Nothing was raised, the person is shown it and decides anew. Taken away altogether: `not-newest`, and the work can go on without a raise.
5. The total leaves no room above what is used, or what is used is not known: `no-room`.
6. `accepted`: that one limit gets the new total, and the work goes on. Both or neither.

Money with `newLimit: null` raises nothing and needs no right to raise: it goes on when there is room by now, for example in a new month or after an administrator raised it.

- `refused`: the work does not exist or is somebody else's, without saying which.
- The same `commandId` with the same content goes on once and gets the same answer; with other content it is `refused`.
- Finished steps and finished calls are not done or paid again. What needed a yes needs it again, except a yes that was given and not used yet.
- An older way to resume a run must not go around these rules (see "Later").

A relay session tells its phone with the event `work-stop` (`stop: null`: goes on again). `work-summarised` says that the older part of a conversation is now given to the model as a summary: how many turns, how many stay word for word, and the summary, or `null` when it stays on the computer. Nothing was deleted.

## Records

`ProjectRecord`, `SessionRecord`, `AgentRecord`, `ConnectionRecord`, `ComputerRecord`. No message carries them yet; one that does must pass their names, titles and labels through `redact`, as the panel snapshot does, and leave the ids as they are.

- A session is the work the person sees (a chat, a coding job, a run). It is neither the relay session, which is one connection of a computer, nor a row of the table `work_sessions`, which groups runs for their owner. `computerId: null` means the server does the work.
- A connection says where its key lies (`keyPlace`), never the key; `billing: "unknown"` is handled like `paid`.
- A computer says with `contract` which version of this contract it knows. `null`: it is offered no run.

## The computer that runs the work

```
server    run-offer
computer  run-claim  ->  run-claimed (claimId, lease, budget, where to go on, open cards, the work) | run-refused
computer  run-heartbeat, run-step, run-call, run-settle, run-card, run-card-close  ->  run-ack | run-refused
server    run-decision (answer to a card), run-stop
computer  run-end  ->  run-ack | run-refused
```

### Who speaks

The messages carry no key and no connection id. The request around them does, as in `../run/executor-contract.md`: the same computer with the same enrolled key signs a statement over the `messageId` and the digest of the exact bytes of the message. Ids in a message are compared with that and prove nothing. A computer sees only its owner's work.

That contract hands **one approved step** of a run the **server** works on to a computer. Here the computer holds the **whole** run, and the server offers none of its steps there. No message of one is valid in the other.

### Claim

- One claim at a time holds a run; the server does not work on it meanwhile. Each later message names the `claimId`.
- An offer is only a hint. **`run-claimed.goesOnFrom` binds:** the newest checkpoint and every finished step, also after a lost lease or a `continue` that came after the offer. `null`, and only that, means from the beginning.
- A checkpoint made by a computer exists on that computer only. Another one gets `other-computer`; the person goes on there or starts anew. One without a checkpoint but with finished steps goes on after them, on any computer.
- `work` is what the run has to do: its input, its steps in order (the same `group` may run side by side) and its agents with instructions, model, effort and tools. It is sent only in the answer to a claim, is not redacted, and is not buffered for or sent to any other device. A tool in the list is allowed to be asked for; whether it needs a yes stays the rule of the computer and the person.
- Order of refusals: `refused`, `stopped`, `taken`, `unknown-call`, `other-computer`.

### Lease

- `leaseMs` counts from the **first** sending of that claim or heartbeat (that `messageId`). A repeat gets the same answer and starts nothing anew, so the computer never believes in its lease longer than the server.
- The time gone is the **larger** of the monotonic and the wall clock: one of them stands still while some computers sleep.
- After waking from sleep or after a restart the lease counts as over until a heartbeat is answered. Until then nothing new starts.
- When it is over, or on `stale-claim`, the computer starts nothing new. The run can then be claimed again, except when an outside call of it has no known end.

### Once, and in order

- **The same `messageId` with the same content** is answered again as before (`duplicate: true`; a claim gets the same `run-claimed` while its lease lasts). This is looked at first. With other content: `conflict`.
- **`sequence`** begins at 1 after each claim and grows by one for every message except heartbeats. The server takes them only in this order; `out-of-order` names the missing one, and the computer sends again from there. Any other answer, a refusal too, uses the number up. A new message with a used number: `conflict`. The computer stores number and message together before it sends, so a restart repeats neither.
- **States** follow only the tables `stepNext` and `callNext` in the constants. A late `running` after `completed` is a `conflict` and changes nothing. A step that failed, stopped or has to be done again goes on as the next `attempt`.
- **`callId`:** every `run-call` of one call keeps `stepId`, `attempt`, `kind`, `name`, `maxMicros` and `cardId`. It is booked once: `run-settle` compares `stepId`, `attempt`, `cardId`, `model`, both token counts, `costMicros` and `basis`. All the same: a duplicate, whatever `messageId` or claim brings it.
- **`cardId`** opens one card: `stepId`, `attempt`, `kind`, `text`, `hidden`, `actionHash` and `amountMicros` are compared, as they were sent.
- Other content under one of these ids is a `conflict`, and the first stays.

### What is still taken

| Message | Claim lives | After `run-stop` | Claim over, or run ended |
|---|---|---|---|
| `run-heartbeat` | ack | ack | `stale-claim` |
| `run-step` `running`, `waiting` | ack | `stopped` | `stale-claim` |
| `run-step`, any end | ack | ack | `stale-claim` |
| `run-call` `started` | ack | `stopped` | `stale-claim` |
| `run-call`, any end | ack | ack | **ack** |
| `run-settle` | ack | ack | **ack** |
| `run-card` | ack | `stopped` | `stale-claim` |
| `run-card-close`, `run-end` | ack | ack | `stale-claim` |

What was spent and how a call went is never lost because a claim is over. A late end still has to name a call that the old claim began; it changes that call and never a step of the next claim.

### Calls

- `run-call` `started` is stored by the server **before** a call with a cost or an outside effect is sent out. Only a tool without both may begin with its end.
- A call without a known end is `unknown`, also when its claim is over and no end came. It is not repeated by itself, and the run cannot be claimed (`unknown-call`).
- It is freed by its late end, or by a person who looked and says so with `resolve-call`: `happened` (not done again) or `did-not-happen` (it may be done again). That also works after `run-end`. Whoever may run the work may say it. The answer is recorded as the person's. A late end that says something else is a `conflict` and is shown to them; its cost is booked all the same.

### Money

- `budget` is the limit with the least room now, with its scope and owner. The computer starts a call only when `maxMicros` fits into what is left, and sends `started` with it. From then on that amount counts as used, for the next claim too, until the call is settled.
- `run-settle` is what the computer reports, and the server marks it so. A cut call costs its highest possible amount.
- **A price nobody knows** is `unknown`, not 0. With a money limit over the run such a call (`maxMicros: null`) is not started: the work stops with limit `money` and `used: null`, as the server does today. A raise does not help there, another model does. Without a money limit it runs.
- **A price that is known later:** the same `callId` once more. After `unknown` any known cost is taken, after `worst-case` only the provider's. It is written as a new line, the old one stays, and the newest line is the one that counts and is compared. A known cost never changes.
- A paid tool call names in `run-settle` the `cardId` whose yes allowed it. So every approved spend can be followed from the card to the booking.

### Cards

- **Who answers:** a signed-in person with the right to approve, on another device. Never the connection of the computer that asked, and no agent. What the person decides at the computer itself is not sent as a decision: the computer closes the card with `run-card-close` `decided-here`, and the server records it as said by the computer, not as an approval of its own. `not-needed`: the work took another way.
- **The hash** has one form with the existing approvals (`../approval/exact-action.ts`): `v1:` and the SHA-256 of the canonical action, its amount included. An action that costs money is always a `spend` card. To the server the hash is opaque; the computer acts only when it equals the action in front of it.
- **Proof of a yes:** `signed` is the envelope the person's phone signed (`@braavo/core`, `signed-approval.ts`) and the computer checks it itself. `null` is the word of the server alone. Whether that is enough is a setting on the computer, which no message can change.
- **Hidden text:** when redaction takes a word out of the text, or it holds a character nobody sees, the card becomes `hidden`. It can be refused from another device, but approved only at the computer. A long file name can cause this; the computer then writes a shorter text.
- A no may carry words, an answer must. Words that redaction would change are refused, and the person writes them anew. They are never altered.
- **When the claim ends** the card stays: it belongs to the run. The next claim gets it in `cards`; a decision that was not used yet comes again as `run-decision`, now with the new `claimId`. A yes is used once, for the same `actionHash`. When the run ends or is stopped, open cards are closed as `withdrawn`.

### End, pause, giving back

- **Limit:** `run-end`, outcome `stopped`, with the stop. After `continue` the run comes as a new offer with `continues: true`.
- **`run-stop`:** nothing new starts, what was sent is settled, then `run-end`: mode `end` as `cancelled`, `pause` as `paused` (it rests until a person lets it go on), `hand-back` as `handed-back` (it is offered again). The computer may also pause or hand back by itself. With a call of unknown end the outcome is `unknown`.
- A step at a limit is `stopped` with its stop, never `completed`. `reasoning` is never empty.
- **No receipt from the computer.** The server sends `run-decision` and `run-stop` again after every new connection until the claim ends. The computer uses a decision once for each `cardId`; `run-end` answers a stop.
- **Refusal.** `refused` says nothing more, also for a run or computer that does not exist or is somebody else's.

Free text in messages passes the redaction of the relay (`redactWorkMessage`); a model name gets the narrower pass for ids.

## Later changes

- `WORK_CONTRACT` is the version. A computer says the one it knows in its record and in `run-claim`; `run-claimed.contract` is the lower of both, and neither side sends that claim anything newer. A phone or browser says what it knows with the list of event types it asks for (`include`).
- A later field is optional for the reader, and this page says what its absence means. It never changes the meaning of an old one.
- A new type, or a new value in a list, goes only to a side that said it knows it. To the others the nearest older one is sent, or nothing.
- Nothing is renamed or removed while a released client reads it. First the server understands the new form, then the clients send it.

## Later

Named here so that nobody builds them beside this contract; they have no shape yet: schedules with time zone and missed times; a budget that changes during a claim; drafts and versions of an agent, a board, parent sessions and taking a session over on another device; memory, skills and notes; the history of a chat and chat turns on the computer; layouts and widgets; where the stop is stored, and that the older way to resume a run goes through `continue`.
