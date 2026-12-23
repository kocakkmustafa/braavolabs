# Relay commands v2 (MOB-07)

A phone command says which computer turn it was meant for and can be told what happened to it. Everything is additive and OFF by default; with a side switched off, that side behaves as before.

Switches (only the exact value turns on): platform `RELAY_COMMAND_RECEIPTS=true`, CLI env `BRAAVO_RELAY_RECEIPTS=1`, mobile build flag `EXPO_PUBLIC_RELAY_RECEIPTS=1`.

## Ids

- `commandId`: made by the phone, `^[A-Za-z0-9_-]{8,64}$`, one per user action. A retry of the same action reuses it.
- `turnId`: made by the computer, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.

## Command (`POST /relay/sessions/:id/commands`, plaintext only)

- `steer` may carry `commandId` and `turnId`; `kill` may carry `commandId` only (a Stop is never refused for being about an older turn). `approve` / `reject` are unchanged.
- Switch off: the two fields are dropped as unknown keys and the answer is `202 {success:true}`.
- Switch on, with `commandId`: `202 {success:true, commandId, duplicate:false}` once the command is in the session stream. This is the server receipt; it says nothing about the computer.
  - Same `commandId`, same content: `202` with `duplicate:true`; nothing is published again.
  - Same `commandId`, other content: `409`.
  - A failed publish releases the claim; the answer stays `503`.
  - A second request while the first is still publishing: `503`.
  - The claim lives in Redis per tenant + session + commandId for the lifetime of the command buffer and holds a hash of the command, never its text.
  - Malformed `turnId` or `commandId`: `400`.
- Without `commandId`: as before (a `turnId` is still passed to the host).
- Sealed sessions are unchanged.

## Events (computer to phone)

Both need `include=turn,command-receipt` on poll and stream, and carry ids only, never text.

- `{type:"turn", turnId}`: the computer's current turn; `null` when none is open.
- `{type:"command-receipt", commandId, outcome, turnId?}`: `turnId` is the current turn after handling. `outcome`: `written` (the line was written to the program, not that it ran), `signalled` (the stop signal was sent, not that it ended), `refused_stale_turn`, `refused_not_running`, `refused_busy`, `refused_invalid`, `write_failed`.

With the switch off the platform refuses both types like any unknown type (`400`). Sealed sessions refuse them.

## Computer (`braavo spawn --bridge`)

- Posts `turn` after registration and whenever its current turn changes.
- A `steer` with `turnId` is delivered only if that turn is still current (`refused_stale_turn` otherwise, never retargeted). Without it, it binds to the current turn.
- A command with `commandId` gets one receipt per handling; a `commandId` seen before is not executed again and repeats its stored receipt. The memory of seen ids is bounded.
- Receipts and turn posts are best effort and never block or end the session.

## Phone (companion screen of a `cli` session)

- Sends `commandId` with steer and Stop; sends `turnId` with steer only when a `turn` event named one.
- Says only what it knows. An answer without `commandId` (server switch off) keeps the earlier text. No receipt stays "sent, not confirmed".
- `refused_stale_turn` keeps the typed text so it can be sent again on purpose.
