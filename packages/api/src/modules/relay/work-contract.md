# Shared work contract

One description of project, session, agent, connection, the computer that runs the work, and "limit reached", for server, web, phone, desktop and command line. **Definitions only:** no route, stream, table or client uses them, and the relay refuses every new type like any unknown one.

Source: `protocol.ts` (its copy in `@braavo/core` is the same below the header). Examples for every language: `packages/braavo-core/vectors/relay-contract.json`, section `work`; its constants hold every list of values and every border. The server's decisions are pure functions in `packages/braavo-core/src/work-rules.ts`, their tables are `work.rules`. What screens read is also in `packages/core/src/types/work.ts`.

## Values

- Ids: `^[A-Za-z0-9_-]{1,64}$`, sent exactly as they are. A computer id is a lowercase UUID (`../run/executor-contract.md`). `commandId`: 8 to 64 of the same characters.
- **`messageId`, `callId`, `cardId` and `stopId`**: 16 to 64 of them, made at random with at least 96 bits, never counted up. They are unique in a run across all its claims, also after the computer lost its memory of an earlier one.
- **Not known is `null`**, never 0 and never a missing field. Every field is present.
- Money: whole millionths of a US dollar. Time: milliseconds. Instants: ISO 8601 with seconds and `Z`; those of a computer are for display, its clock decides nothing.
- Free text (names, titles, labels, model names, `reasoning`, `summary`, `text`, `words`): outer white space is taken off first, then the length is counted in Unicode code points, not bytes. Refused: text that is empty or invisible then, NUL and other control characters (tab and line ends are allowed), half a surrogate pair, and the marks that turn the reading direction. U+2068 and U+2069 are allowed, Arabic sentences wrap values in them.
- Ids, hashes and the names of tools and calls are **not redacted**. Nobody may put text of a person or a model into them: a computer uses its own random ids and the registered name of the tool.
- **What does not fit is never cut.** A run with more steps, agents or tools, or with a longer task, instructions or input than the borders is not offered to a computer; the server works on it. Only names and titles are shortened, they are for display.
- Unknown fields are dropped. An unknown value of a list makes the message unreadable: a screen then shows "stopped" or "unknown", never "done".
- No message or record carries a key, a path or an address, or the input and output of a tool. The one exception is `run-claimed.work`: what a person wrote as the task stands there word for word.

## Limit reached

A stop (`WorkStop`) stands **beside** the state of a run, step or chat. It is not a state of its own, so released clients keep reading the states they know.

| Field | Says |
|---|---|
| `limit` | `turns`, `steps`, `retries`, `time`, `money`, `output` (the answer was cut), `context` (the conversation no longer fits the model) or `tokens` (all tokens of the work) |
| `stopId` | this one stop. Every stop gets a new one, so an answer to an earlier stop never counts for a later one at the same point. The stop in `run-step` and in the `run-end` after it is the same |
| `scope`, `ownerId` | whose limit, and its id: this step, run or chat, or its agent, project, company or the account (the only one without an id). The last four limit money only, mostly by the month |
| `limitValue`, `used` | in the unit of the limit. `used` may be below: a call that could pass the limit is not started. Money with `used: null`: a price is not known |
| `kept` | finished steps and turns, whether a cut answer is stored, and `checkpointId`, the saved point (`null`: none; the work goes on after its finished steps, and without those from its beginning; the screen says so). `run-step` and `run-end` name the same point beside their stop |

Allowed beside it: run `PAUSED`, `WAITING_APPROVAL`, `FAILED`; step `PENDING`, `FAILED`; chat `waiting`, `idle`, `ended`. Never a state that says finished, cancelled or running. When the work goes on or is ended, the stop is taken away.

The server's money limits (`../spend-cap/spend-stop.md`) have the same scopes, with two other names: `tenant` is `account`, `job` is `run`. Its `project` limit belongs to the pipeline of the run, so `ownerId` is that pipeline's id.

### Going on

A person's command, `continue`, names the stop, the limit with its scope and owner, and `seenLimit`, the value the person saw. Nothing goes on by itself. The server answers with `work-answer`, in this order (`decideContinue`):

1. The stop is no longer this one (another stop, limit, scope or owner, or the work goes on or ended already): `not-newest`. So a late answer to the limit of a run never raises the limit of the company.
2. The step has stopped, but the claim of its run still lives: `too-early`. Nothing was raised. A screen offers `continue` only when the run stands at its limit, which is after `run-end` or the lost lease.
3. Every limit except money: `newLimit` is `null`, the same allowance once more: `accepted`.
4. Money with `newLimit`, the new total. **Who may raise it:** for step, run and chat whoever may run the work; for agent, project, company and account an administrator. Never an agent, and never a computer on its own. Otherwise `not-allowed`.
5. The limit is no longer `seenLimit`: `limit-changed` with the value now. Nothing was raised, the person is shown it and decides anew. Taken away altogether: `not-newest`, and the work can go on without a raise.
6. The total leaves no room above what is used, or what is used is not known: `no-room`.
7. `accepted`: that one limit gets the new total, and the work goes on. Both or neither.

Money with `newLimit: null` raises nothing and needs no right to raise: it goes on when there is room by now, for example in a new month or after an administrator raised it.

- A limit keeps the same things as a lost lease: the saved point, the finished steps and the calls that happened outside. What is missing is done again, never more.
- `refused`: the work does not exist or is somebody else's, without saying which.
- The same `commandId` with the same content counts once and gets the same answer; with other content it is `refused`.
- Finished steps and finished calls are not done or paid again. What needed a yes needs it again, except a yes that is still usable (see "Cards").
- An older way to resume a run must not go around these rules (see "Later").

A relay session tells its phone with the event `work-stop` (`stop: null`: the stop is over; the state says whether the work goes on or was ended). `work-summarised` says that the older part of a conversation is now given to the model as a summary: how many turns, how many stay word for word, and the summary, or `null` when it stays on the computer. Nothing was deleted.

## Records

`ProjectRecord`, `SessionRecord`, `AgentRecord`, `ConnectionRecord`, `ComputerRecord`. No message carries them yet; one that does must pass their names, titles and labels through `redact`, as the panel snapshot does, and leave the ids as they are.

- A session is the work the person sees (a chat, a coding job, a run). It is neither the relay session, which is one connection of a computer, nor a row of the table `work_sessions`, which groups runs for their owner. `computerId: null` means the server does the work.
- A connection says where its key lies (`keyPlace`), never the key; `billing: "unknown"` is handled like `paid`.
- `pauseId` is set while a person lets a run rest. A paused run is shown as `waiting`, never as finished.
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

### The run

| State | Comes from | May be claimed | Leaves by |
|---|---|---|---|
| offered | start, lost lease without a stop, `handed-back`, `continue`, `go-on` | yes | a claim; a person pauses or ends it |
| claimed | `run-claimed` | `taken` | `run-end`, or the lease runs out |
| limit | `run-end` `stopped`, or a claim that ended any other way after a step had stopped at a limit | `limit` | `continue`; a person ends it. A pause changes nothing, it rests already |
| paused | `run-end` `paused`, or a person while it was offered | `paused` | `go-on`; a person ends it |
| ended | `completed`, `failed`, `cancelled`, or a person | `ended` | nothing. Doing it again is a new run |

- **After a claim** (`afterClaim`) the state follows from the `run-end`, or from the lost lease, and from what the person had asked with `run-stop`. What they asked holds also when the computer never answers: after `end` the run is ended, after `pause` it is paused and not offered again. A run that stopped at its limit stays there, whatever else was asked, except `end`.
- **`go-on`** lifts one pause and names it with `pauseId`, new for every pause. Whoever may run the work may say it. A later pause, a limit or an end: `not-newest`. While the computer has not ended its claim yet, there is no pause to lift. It raises and checks no limit; the limits hold for what comes then.
- An open card is no state: the run may be claimed, and the next claim waits for that card where it needs it.
- How a person asks for a pause or an end stays the way each surface has today.

### Claim

- One claim at a time holds a run; the server does not work on it meanwhile. Each later message names the `claimId`.
- An offer is only a hint. What the run is now decides (`decideClaim`), so an old offer never goes around a limit, a pause or an end.
- **`run-claimed.goesOnFrom` binds:** the newest checkpoint, every finished step and the calls that happened outside in steps which are not finished (`doneCalls`), also after a lost lease or a `continue` that came after the offer. `null`, and only that, means from the beginning.
- **`doneCalls`:** the same action (`actionHash`) in the same step is not done again, unless the person says yes to it again on a new card. Without this a step that begins anew would send the same message twice. A run has at most 500 calls outside; the next `started` is `refused`.
- `work.steps[].attempt` is the number the next attempt of that step has. When a claim ends, by its lease or by any `run-end`, the server closes the attempts it left open as `unknown`.
- `limits` are all limits of the run and of its steps other than money, with what is used; there is room for every kind in every step. After a `continue` the allowance counts from 0 again. The computer stops by them.
- A checkpoint made by a computer exists on that computer only. Another one gets `other-computer`; the person goes on there or starts anew. The same answer comes when the person chose another computer for the run. **Finished steps** go the same way: their results stay on the computer that made them and no message carries them, so only that computer gets the run, `other-computer` for every other one. Steps the server finished, and a point only the server has, are not handed over either: with such steps no computer gets the run, a point alone is sent as `null`. Taking a begun run to another computer is a later order. If the computer itself no longer has the point, it goes on after its finished steps; `doneCalls` bind all the same. If it lost the results too, it ends the run as `failed`.
- `work` is what the run has to do: its input, its steps in order (the same `group` may run side by side) and its agents with instructions, model, effort and tools. It is sent only in the answer to a claim, is not redacted, and is not buffered for or sent to any other device. A tool in the list is allowed to be asked for; whether it needs a yes stays the rule of the computer and the person.
- Order of refusals: `refused`, then `taken`, `limit`, `paused` or `ended`, then `unknown-call`, `other-computer`.

### Lease

- `leaseMs` counts from the **first** sending of that claim or heartbeat (that `messageId`). A repeat gets the same answer and starts nothing anew, so the computer never believes in its lease longer than the server.
- The time gone is the **larger** of the monotonic and the wall clock: one of them stands still while some computers sleep.
- After waking from sleep or after a restart the lease counts as over until a heartbeat is answered. Until then nothing new starts.
- When it is over, or on `stale-claim`, the computer starts nothing new. The run can then be claimed again, except when a call outside has no known end, or the person asked for a pause or an end.

### Once, and in order

- **The same `messageId` with the same content** is answered again as before (`duplicate: true`). This is looked at first. With other content: `conflict`. A claim gets the same `run-claimed` while that claim lives, afterwards `stale-claim`; going on then needs a claim with a new `messageId`.
- **`out-of-order` is not an answer that is kept.** That message counts as never seen: after the missing ones it is sent again with the same `messageId` and `sequence`, and is taken then. Every other answer is kept.
- **`sequence`** begins at 1 after each claim and grows by one for every message except heartbeats. The server takes them only in this order; `out-of-order` names the missing one, and the computer sends again from there. Every kept answer, a refusal too, uses the number up. A new message with a used number: `conflict`. The computer stores number and message together before it sends, so a restart repeats neither. It checks and cleans a message with this contract before that: one that its own check refuses gets no number, or it would block everything after it.
- **States** follow only the tables `stepNext` and `callNext` in the constants. A late `running` after `completed` is a `conflict` and changes nothing. A step that failed, stopped or has to be done again goes on as the next `attempt`.
- **`callId`:** every `run-call` of one call keeps `stepId`, `attempt`, `kind`, `name`, `outside`, `actionHash`, `maxMicros` and `cardId`. It is booked once: `run-settle` must name the `stepId`, `attempt` and `cardId` of its `run-call`, and compares `stepId`, `attempt`, `cardId`, `model`, both token counts, `costMicros` and `basis`. All the same: a duplicate, whatever `messageId` or claim brings it.
- **`cardId`** opens one card: `stepId`, `attempt`, `kind`, `text`, `hidden`, `actionHash` and `amountMicros` are compared, as they were sent.
- **When the message before never came:** a gap in `sequence` shows it, and the computer sends what is missing. If it was never written, nothing is assumed. A step cannot begin with its end, a `started` needs its step `running`, a card needs it `running` or `waiting` (`fitsStep`), a `run-card-close` needs its card (`decideClose`), and `completed` needs every step completed (`mayEndAs`): otherwise `conflict`, and nothing changes. The end of a call and a settlement are taken all the same, see "Calls" and "Money".
- Only what was taken counts here: a refused `started` leaves its `callId` unused.
- Other content under one of these ids is a `conflict`, and the first stays.
- **Order of looking:** who speaks; the kept answer; `sequence`; the table below; the state or id it continues; for `started` the card and the money. The first refusal is the answer.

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

What was spent and how a call went is never lost because a claim is over. A late end changes that call and never a step of the next claim.

### Calls

- **`outside`:** the call changes something outside the computer's own work: it sends, publishes, buys, deletes or writes elsewhere. In doubt it is `true`. A model call never is.
- A call with a cost, with a card or with `outside` waits for the `run-ack` of its `started`, then begins at once and only while the lease lasts. Did the computer sleep or restart in between and it is certain that nothing was sent, the call ends as `failed` and is settled with `no-charge`, 0. Only a call without all three may begin with its end.
- **An end without its `started`** (`decideCallEnd`), in a living claim or a later one: the call has happened, so it is taken and its money counts. Only an `outside` call that `succeeded` joins `doneCalls`, and only an `outside` call that is `unknown` asks the person; for a call inside there is nothing to protect or to ask. If it needed a `started`, the server marks it and shows the person that it was done without asking; a yes it names is used up. A refusal would hide it, and the next claim would do it again. Should it be number 501 in `doneCalls`, which no claim could carry, the server ends the run as `failed` when the claim is over and shows the person why.
- At `started` the server looks at the card, then at the money (`decideStart`), and takes both together with the message: the yes is used up and the amount counted. `no-approval`: the computer asks with a new card or takes another way. `no-room` names the limit in `run-refused.limit`, also when `budget` was `null`: the computer copies its scope, owner and values into the stop (`used` is `null` when the price of this call or of an earlier one is not known).
- **A call outside without a known end** is `unknown`, also when its claim is over and no end came. It is not repeated by itself, and the run cannot be claimed (`unknown-call`).
- **Any other call without a known end**, above all a model call, holds nothing up: the step may ask the model again. Its highest cost stays counted until a settlement comes.
- A call outside is freed by its late end, or by a person who looked and says so with `resolve-call`: `happened` (not done again) or `did-not-happen` (it may be done again). That also works after `run-end`. Whoever may run the work may say it. Only a call that is `unknown`, or whose claim is over, is asked about; otherwise `not-newest`. The answer is recorded as the person's. `did-not-happen` also takes its amount out of what is used; after `happened` it stays counted until it is settled. A late end that says something else is a `conflict` and is shown to them; its cost is booked all the same, and a late `succeeded` joins `doneCalls`.

### Money

- `budget` is the limit with the least room now, with its scope and owner. The server looks at every limit over the run again at each `started`. The computer starts a call only when `maxMicros` fits into what is left, and sends `started` with it. From then on that amount counts as used, for the next claim too, until the call is settled.
- `run-settle` is what the computer reports, and the server marks it so. A cut call costs its highest possible amount.
- **A price nobody knows** is `unknown`, not 0. With a money limit over the run such a call (`maxMicros: null`) is not started: the work stops with limit `money` and `used: null`, as the server does today. A raise does not help there, another model does. Without a money limit it runs.
- **A price that is known later:** the same `callId` once more. After `unknown` any known cost is taken, after `worst-case` only the provider's. It is written as a new line, the old one stays, and the newest line is the one that counts and is compared. A known cost never changes.
- A paid tool call names in `run-settle` the `cardId` whose yes allowed it. So every approved spend can be followed from the card to the booking. Every tool call that costs money, or whose price nobody knows, has a `spend` card, also when it changes nothing outside; model calls run under the limits alone. Its highest cost may not be above the amount shown there. A settlement without a known call is booked and shown, money is never lost.

### Cards

- **Who answers:** a signed-in person with the right to approve, on another device. Never the connection of the computer that asked, and no agent. What the person decides at the computer itself is not sent as a decision: the computer closes the card with `approved-here`, `rejected-here` or `answered-here`, and the server records it as said by the computer, not as an approval of its own. Only `approved-here` allows a call; a question cannot be approved, and only a question is answered. `not-needed`: the work took another way; that also gives back a yes nobody used.
- **The first decision stands** (`cardNext`): only an open card is decided, on whichever side. Every later decision or close is a `conflict`, and the computer goes by the first one.
- **At most 50 cards** of a run are open or hold an unused yes. A no and an answer do not count. The next `run-card` is `refused` and opens nothing; the computer waits for a decision or closes a card first.
- **The hash** has one form with the existing approvals (`../approval/exact-action.ts`): `v1:` and the SHA-256 of the canonical action, its amount included. An action that costs money is always a `spend` card. To the server the hash is opaque; the computer acts only when it equals the action in front of it.
- **How long a yes counts:** 30 minutes after the decision, by the server's clock, like the existing approvals (`CARD_USE_MS`, `cardAllows`), and only while the person who gave it may still give it. This holds for `approved-here` too, from the time its message was taken. It is looked at when the call starts, never by the computer's clock. An unused yes that ran out closes the card: the computer gets `run-decision` `withdrawn`, the next claim does not see the card, and the action needs a new card. A no and an answer do not run out, they allow nothing. An open card waits without an end.
- **A yes is used once,** for one call with the same `stepId` and `actionHash`, in whatever claim or attempt.
- **Proof of a yes:** `signed` is the envelope the person's phone signed (`@braavo/core`, `signed-approval.ts`) and the computer checks it itself. What it expects comes from here, never from the envelope or the message:

  | In the envelope | The computer expects |
  |---|---|
  | `actionId`, `actionHash`, `runId` | its own `cardId`, the hash it made itself, the run it holds |
  | `decision` | `APPROVED` for `approved`, `REJECTED` for `rejected` |
  | `tenantId`, `userId` | its own sign-in |
  | `deviceId`, `keyId`, `sessionId`, the public key | the phone it was paired with, as stored on the computer when they were paired |
  | `approvalId`, `nonce`, `expiresAtMs` | made by the server, so the computer has no value of its own. It takes them from the envelope, they prove nothing: its own random `cardId`, used once, closes replay. `expiresAtMs` must lie ahead, by at most 24 hours |

  One of the first four rows is missing on the computer: the signature cannot be checked. An envelope version that also signs the words of a no is checked against `words`. A signature that is there and does not match, or cannot be checked, is no yes at all: nothing starts, and it never counts as `signed: null`. `null` is the word of the server alone. Whether that is enough is a setting on the computer, which no message can change.
- **Hidden text:** when redaction takes a word out of the text, or it holds a character nobody sees, the card becomes `hidden`. It can be refused from another device, but approved only at the computer. A long file name can cause this, and so can an emoji or a word joined by invisible characters; the computer then writes a plainer text.
- A no may carry words, an answer must. Words that redaction would change are refused, and the person writes them anew. They are never altered.
- **When the claim ends** the card stays: it belongs to the run. The next claim gets it in `cards`, with kind, text and state, so a computer that lost its memory knows what was asked: every open card and unused yes, then the newest no and answers of steps that are not finished, 100 in all. What no longer fits is asked again. A decision from another device comes once more as `run-decision`, with the new `claimId`, its words and signature. An unused `approved-here` has no `run-decision`: its state in `cards` is the yes, its 30 minutes run on, and the computer uses it like any other. The words of an `answered-here` stayed on the computer; if it lost them, it asks again. At a limit, in a pause and after giving back it stays as well, but the time of a yes runs on. When the run is ended, every card without a used decision is closed as `withdrawn`.

### End, pause, giving back

- **Limit:** `run-end`, outcome `stopped`, with the stop. After `continue` the run comes as a new offer with `continues: true`.
- **`run-stop`:** nothing new starts, what was sent is settled, then `run-end`: mode `end` as `cancelled`, `pause` as `paused` (it rests until `go-on`), `hand-back` as `handed-back` (it is offered again). A later `run-stop` may only be stronger: `end` over `pause` over `hand-back`. The computer may also pause or hand back by itself. With a call outside of unknown end the outcome is `unknown`, at a limit `stopped`; the person is asked about that call in both cases before the run can be claimed.
- A step at a limit is `stopped` with its stop, never `completed`. `reasoning` is never empty.
- **No receipt from the computer.** The server sends `run-decision` and `run-stop` again after every new connection until the claim ends. The computer uses a decision once for each `cardId`, and only one with the `claimId` it holds; `withdrawn` takes back a yes it has not used; `run-end` answers a stop.
- **Refusal.** `refused` says nothing more, also for a run or computer that does not exist or is somebody else's.

Free text in messages passes the redaction of the relay (`redactWorkMessage`); a model name gets the narrower pass for ids.

## Later changes

- `WORK_CONTRACT` is the version. A computer says the one it knows in its record and in `run-claim`; `run-claimed.contract` is the lower of both, and neither side sends that claim anything newer. A phone or browser says what it knows with the list of event types it asks for (`include`).
- A later field is optional for the reader, and this page says what its absence means. It never changes the meaning of an old one.
- A new type, or a new value in a list, goes only to a side that said it knows it. To the others the nearest older one is sent, or nothing.
- Nothing is renamed or removed while a released client reads it. First the server understands the new form, then the clients send it.

## Later

Named here so that nobody builds them beside this contract; they have no shape yet: schedules with time zone and missed times; a budget that changes during a claim; drafts and versions of an agent, a board, parent sessions and taking a session over on another device; memory, skills and notes; the history of a chat and chat turns on the computer; layouts and widgets; where the stop is stored, and that the older way to resume a run goes through `continue`.
