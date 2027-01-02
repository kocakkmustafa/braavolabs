# Shared work contract

One description of project, session, agent, connection, the computer that runs the work, and "limit reached", for server, web, phone, desktop and command line. **Definitions only:** no route, stream, table or client uses them, and the relay refuses every new type like any unknown one.

Source: `protocol.ts` (its copy in `@braavo/core` is byte-identical). Examples for every language: `packages/braavo-core/vectors/relay-contract.json`, section `work`; its constants hold every list of values. What screens read is also in `packages/core/src/types/work.ts`.

## Values

- Ids: `^[A-Za-z0-9_-]{1,64}$`, sent exactly as they are. A computer id is a lowercase UUID (`../run/executor-contract.md`). `messageId` and `commandId`: 8 to 64 of the same characters.
- **Not known is `null`**, never 0 and never a missing field. Every field is present.
- Money: whole millionths of a US dollar. Time: milliseconds. Instants: ISO 8601 with seconds and `Z`; those of a computer are for display, its clock decides nothing.
- Free text (names, titles, labels, model names, `reasoning`, `summary`, `text`, `answer`): outer white space is taken off first, then the length is counted in Unicode code points, not bytes. Text that is empty then is refused.
- Unknown fields are dropped. An unknown value of a list makes the message unreadable: a screen then shows "stopped" or "unknown", never "done".
- No message or record carries a key, a path, an address or the input and output of a tool.

## Limit reached

A stop (`WorkStop`) stands **beside** the state of a run, step or chat. It is not a state of its own, so released clients keep reading the states they know.

| Field | Says |
|---|---|
| `limit` | `turns`, `time`, `money`, `output` (the answer was cut) or `context` (the conversation no longer fits the model) |
| `scope` | whose limit: this step, run or chat, or that of its agent or company |
| `limitValue`, `used` | in the unit of the limit. `used` may be below: a call that could pass the limit is not started |
| `kept` | finished steps and turns, whether a cut answer is stored, and `checkpointId`, the point to go on from (`null`: only a new start is possible) |

Allowed beside it: run `PAUSED`, `WAITING_APPROVAL`, `FAILED`; step `PENDING`, `FAILED`; chat `waiting`, `idle`, `ended`. Never a state that says finished, cancelled or running. When the work goes on, the stop is taken away.

**Going on** is a person's command, `continue`, with the checkpoint and the limit it answers:

- Finished steps and finished tool calls are not done or paid again. What needed a yes needs it again.
- `money`: `newLimit` is the new total the person saw. It must be above the old one. Nothing else raises a money limit.
- Every other limit: `newLimit` is `null`, the same allowance once more.
- The same `commandId` goes on once. A checkpoint that is no longer the newest of this work is refused.
- Nothing goes on by itself.

A relay session tells its phone with the event `work-stop` (`stop: null`: goes on again).

## Records

`project`, `session`, `agent`, `connection`, `computer`. No message carries them yet; one that does must pass their names, titles and labels through `redact`, as the panel snapshot does, and leave the ids as they are. A session is the work the person sees (a chat, a coding job, a run), not the relay session, which is one connection of a computer. `computerId: null` on a session means the server does the work. A connection says where its key lies (`keyPlace`), never the key; `billing: "unknown"` is handled like `paid`.

## The computer that runs the work

The signed-in connection decides who speaks; ids in a message are compared with it and prove nothing. A computer sees only its owner's work.

```
server    run-offer
computer  run-claim  ->  run-claimed (claimId, lease, budget) | run-refused
computer  run-heartbeat, run-step, run-tool, run-settle, run-card  ->  run-ack | run-refused
server    run-decision (answer to a card), run-stop
computer  run-end  ->  run-ack
```

- **Claim.** One claim at a time holds a run; the server does not work on it meanwhile. Each later message names the `claimId`.
- **Lease.** `leaseMs` counts on the computer's monotonic clock from the **first** sending of that claim or heartbeat (that `messageId`). A repeat gets the same answer and starts nothing anew, so the computer never believes in its lease longer than the server. A repeat that arrives after the lease is over gets `stale-claim`. When it is over, or on `stale-claim`, the computer starts nothing new. The run can then be claimed again, except when an outside action of it has no known end.
- **Once.** The same `messageId` with the same content is taken once and answered again (`duplicate: true`; a claim gets the same `run-claimed` while its lease lasts). With other content it is `conflict`. In `run-settle` a `callId` is booked once and a `cardId` opens one card, whatever message brings them: the same content again is a duplicate, other content a `conflict`.
- **Steps.** `reasoning` is never empty. A step at a limit is `stopped` with its stop, never `completed`. `unknown`: an outside action may have happened; it is not repeated by itself.
- **Tools.** The states of one call come as separate messages with the same `callId`, `stepId`, `attempt` and `tool`. Allowed: `started`, then one of `succeeded`, `failed`, `unknown`; an end without `started` for a tool without an outside effect; after `unknown` once more `succeeded` or `failed`, when the computer finds out. Anything else is a `conflict`. `started` is sent before a tool with an outside effect runs. Without a later message its end is `unknown`.
- **Spend.** `run-settle` is what the computer reports, and the server marks it so. It books paid model calls and paid tool calls; a tool call that used no model has `model: null` and no tokens, and carries the `callId` of its `run-tool`. A call that began under a claim is also booked after the claim ended. A cut call costs its highest possible amount. A price nobody knows is `unknown`, not 0.
- **Cards.** The hash of a card is made by the computer and names exactly one action; to the server it is opaque. `approved` carries it back, and the computer acts once and only when it equals the action in front of it. An action that costs money is always a `spend` card. A card waits until somebody decides or it is withdrawn.
- **Limit.** The computer ends the claim with `run-end`, outcome `stopped`. The server shows the person the card. After `continue` the run comes as a new offer with its `checkpointId`.
- **Stop.** After `run-stop` nothing new starts; what was sent is settled, then `run-end` with `cancelled`, or `unknown`.
- **No receipt from the computer.** The server sends `run-decision` and `run-stop` again after every new connection until the claim ends. The computer uses a decision once for each `cardId`; `run-end` answers a stop.
- **Refusal.** `refused` says nothing more, also for a run or computer that does not exist or is somebody else's.

**Not in these messages:** what the run has to do (its input, its steps and the instructions of its agents). `run-offer` carries only a title to show. The computer may read the rest only with a live claim; that request is not defined here.

**Beside the executor contract** (`../run/executor-contract.md`): that one hands a single approved computer step of a run the **server** works on to a computer, with signed statements. Here the computer holds the **whole** run, and the server offers none of its steps there. The computer is the same one, with the same id. No message of one is valid in the other.

Free text in messages passes the redaction of the relay (`redactWorkMessage`); ids, hashes and tool names stay as they are, and a model name gets the narrower pass for ids.
