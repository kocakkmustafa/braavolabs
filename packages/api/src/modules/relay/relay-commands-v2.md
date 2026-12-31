# Relay commands v2 (MOB-07)

A phone command says which computer turn it was meant for and can be told what happened to it. Everything is additive and OFF by default; with a side switched off, that side behaves as before. The queue rules below hold with the switch off too, except for the expiry.

Switches (only the exact value turns on): platform `RELAY_COMMAND_RECEIPTS=true`, CLI env `BRAAVO_RELAY_RECEIPTS=1` (`spawn --bridge` and the daemon chat), desktop build flag `VITE_BRAAVO_RELAY_RECEIPTS=1`, mobile build flag `EXPO_PUBLIC_RELAY_RECEIPTS=1`. Turn the platform on first: an older or switched-off platform refuses the two event types. Sealed sessions need no switch of their own: the receipts travel inside `RELAY_SEALED_ENVELOPE`.

## Ids

- `commandId`: made by the phone, `^[A-Za-z0-9_-]{8,64}$`, one per user action. Only the message itself sent again reuses it (see "Phone"); the same words typed anew are a new action, and every Stop tap gets a new one.
- `turnId`: made by the computer, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.

## Command (`POST /relay/sessions/:id/commands`, plaintext only)

- `steer` may carry `commandId` and `turnId`; `kill` may carry `commandId` only (a Stop is never refused for being about an older turn). `approve` / `reject` are unchanged.
- Switch off: the two fields are dropped as unknown keys and the answer is `202 {success:true}`.
- Switch on, with `commandId`: `202 {success:true, commandId, duplicate:false}` once the command is in the session stream. This is the server receipt; it says nothing about the computer.
  - Same `commandId`, same content: `202` with `duplicate:true`; nothing is published again.
  - Same `commandId`, other content: `409`.
  - A failed publish releases the claim; the answer stays `503`.
  - A second steer request while the first is still publishing: `503`. An unfinished claim expires after 30 seconds.
  - A `kill` is never held back by an unfinished or unreadable claim: it is published again (repeating a Stop is harmless).
  - The confirmed claim lives in Redis per tenant + session + commandId for the lifetime of the command buffer and holds a hash of the command, never its text.
  - Malformed `turnId` or `commandId`: `400`.
- Without `commandId`: as before (a `turnId` is still passed to the host).
- Sealed session: a readable `steer` stays refused (`409`). Its `commandId` and `turnId` travel inside the sealed command, so the relay neither sees nor de-duplicates them; the computer does. A `kill` is readable there as before and may carry a `commandId` (random, says nothing); a `turnId` on it is dropped.

## Queue (SOH-04)

The relay keeps up to 250 commands of a session for one hour after the newest one. The computer's command stream (`GET /relay/sessions/:id/commands`) hands them over in the order of their sequence numbers, each one once per connection; a computer that comes back names its last sequence (`Last-Event-ID`). When a computer connects and finds the Stop that ended the session, it gets only that Stop; instructions before it are not handed over and nothing is reported about them.

- The relay notes the highest sequence the computer was handed, or came back with. When the queue is full, the oldest command makes room only if the computer had it. Is the oldest one still waiting, the new command is refused with `503`, code `RELAY_QUEUE_FULL`: nothing was sent, its `commandId` is free again, and the phone keeps the words. A Stop is always taken, also by a full queue. The same holds for sealed commands.
- Redis connection lost and back: the stream subscribes again, then reads the queue from the last sequence it handed over. The same happens when a sequence is missing between two commands, and at the 25-second check when the stored sequence is ahead. If the queue cannot be read, the stream ends without `done` and the computer connects again.
- A publish that Redis did not answer before the connection was lost is sent again by the client; the script then repeats its first answer and queues nothing twice. The same holds for a `steer` that the phone sends again with the same `commandId` and content; a Stop is always published again.
- Switch on, `steer` with `commandId`: after 10 minutes in the queue it is not handed over any more. The phone gets at most one receipt `refused_expired` from the relay, unless the computer already answered that command. The age is checked when a computer takes the queue. While none connects, it is checked when the phone asks for events with `include=command-receipt` (at most every 10 seconds, on its stream every 25 seconds) and when the queue is full; there an instruction the computer never had is told as expired after 11 minutes and leaves the queue. A Stop never expires.

## Events (computer to phone)

Both need `include=turn,command-receipt` on poll and stream, and carry ids only, never text.

- `{type:"turn", turnId}`: the computer's current turn; `null` when none is open.
- `{type:"command-receipt", commandId, outcome, turnId?}`: `turnId` is the current turn after handling. `outcome`: `written` (the line was written to the program, not that it ran), `signalled` (the stop signal was sent, not that it ended), `refused_stale_turn`, `refused_not_running`, `refused_busy`, `refused_invalid` (not one plain line), `refused_redacted` (the relay blanked a part of the text, for example a long code), `refused_settings` (the program did not confirm the restricted settings), `refused_not_steerable` (the running turn takes no message), `refused_program` (the program answered with an error), `refused_expired` (told by the relay: not handed over within 10 minutes), `refused_not_taken` (the computer could not take the message; it was certainly not run), `write_failed` (not known: it may have run).

With the switch off the platform refuses both types like any unknown type (`400`). A sealed session refuses them readable: there they are inner types of the sealed envelope, all padded to one length, so that the outcome cannot be told from the size. There is no readable receipt in it: the relay lets no sealed command expire, and a phone ignores a readable receipt or turn there.

## Computer (every mode)

One contract for the command line, the daemon chat, the desktop and sealed sessions. A computer that cannot confirm says `write_failed` or nothing; one that certainly did not hand the message on says `refused_not_taken`; it never says that something ended because a Stop was sent.

- Posts `turn` after registration, also when the session is registered again in the middle of a turn, and whenever its current turn changes.
- A `steer` with `turnId` is delivered only if that turn is still current (`refused_stale_turn` otherwise, never retargeted). Without it, it binds to the current turn.
- A command with `commandId` gets one receipt per handling; a `commandId` seen before is not executed again and repeats its stored receipt. The memory of seen ids is bounded.
- Receipts and turn posts are best effort and never block or end the session.
- Daemon chat: one turn per message (`chat-<uuid>`). `written` means that the message is stored in the conversation. The computer keeps the ids and outcomes (never text) of the last commands on disk; after a restart a message whose end is not known is answered with `write_failed` and is not run again. A message that could not be stored, or whose id could not be kept, is answered with `refused_not_taken`. That word is used only when the message can never run later: a computer that took it before, also under an earlier host of the sealed session, repeats its true answer; a command cursor that cannot be kept forgets the stored session, so nothing of it is delivered again.
- Desktop: one turn per run (`run-<uuid>`). `refused_program`: the computer has to be set up first (no company, no model, daemon offline). After `signalled` an `audit` line names what could not be confirmed, before the session ends.
- Sealed session: the computer also answers for messages it drops after opening them (`refused_expired` when older than 10 minutes by the server's own time, `refused_not_running` when a Stop came between, `refused_not_taken` when the list of phones cannot be read). It says nothing to a phone that was removed and cannot answer for a frame that it cannot open.

## A Stop during a model call

- Local program and local model call: the signal ends the program, or the call to the provider is aborted. A call that was sent and cut is booked with the usage the provider reported, otherwise with its worst case, never with zero. A Stop that came before the request was handed over sends nothing and books nothing; in doubt the call is booked.
- What a running tool already changed stays, and the computer says so.
- Work on the server (a cascade or compare that the desktop started, a server run): the client stops waiting. A model request that is already with the provider is not recalled; its cost is recorded, and the phone is told that it may still finish.

## Phone (companion screen, daemon chat, company panel)

- Sends `commandId` with steer and Stop; sends `turnId` with steer only when a `turn` event named one.
- Companion screen: a steer that nobody answered (no HTTP answer, a `5xx`, or the silence below) keeps its `commandId` as long as its words stand in the field, however late and in whatever turn it is sent again. It ends when the field is emptied or typed over, with a Stop, or with a receipt: the same words typed anew are a new command.
- Daemon chat and company panel: the same words within 60 seconds of their last message without an answer are that message again and take its bubble's place; later they are a new one. When that repeat is not sent after all, the first bubble comes back with its id. `duplicate:true` is shown as "already sent".
- After a steer that named a turn, the next steer waits for the receipt, a new `turn`, or 4 polls. A Stop never waits.
- A late receipt never replaces the message of a newer command. In the daemon chat each message keeps its id and its receipt with the bubble; messages there name no turn.
- Sealed session: after the silence below the words come back into the empty field, because the computer drops what it cannot open without a word. Sent again from there they keep their id.
- `write_failed` is shown as "delivery could not be confirmed": the turn may have started. `refused_not_taken` is shown as not run, and the words come back.
- When the wait for a Stop's answer ends without one, that is said once, whatever was typed or sent since; a screen opened later does not wait for that Stop again. A Stop that did not go out is told at once and leaves no wait behind.
- A steer whose sending failed, or that was refused late, is named with its words when these are no longer in the field, also after the screen was left.
- Says only what it knows. An answer without `commandId` (server switch off) keeps the earlier text. "Sent" means that the relay took it; after 8 polls without a receipt it says that the computer has not answered and may be offline or too old.
- Every `refused_*` keeps the typed text so it can be changed or sent again on purpose. A `written` receipt clears it, also when the HTTP answer was lost.
