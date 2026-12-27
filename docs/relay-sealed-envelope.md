# Sealed relay frames (ONY-15)

Status: increments 1 (frames), 2 (sealed sessions), 3 (client contract: authenticated events, sealed approval dialog, join and rotation flow, rate limit) and 4 (the lasting phone key), behind `RELAY_SEALED_ENVELOPE` (default OFF). Code: `packages/api/src/modules/relay/sealed.ts`, `sealed-session.ts`, `router.ts`.

## Goal
Private content passes between a local session (desktop or CLI) and the owner's paired phones as ciphertext. The relay stores and forwards it but cannot decrypt it. The relay never holds a private key.

## Keys
- **Identity:** an ES256 (P-256) key: a phone's lasting key, vouched for by its paired key (increment 4), and, from increment 2, the host's enrolled executor key (see "Sealed sessions").
- **Agreement:** a fresh X25519 key for each session and epoch. It is published with a binding, an ES256 signature (IEEE P1363, base64url) over
  `braavo.relay.agreement.v1\n<keyId>\n<agreementPub>\n<sessionId>\n<epoch>`.
  A peer that cannot verify the binding against the identity key it trusts rejects the key.
- **Content key:** 32 random bytes per epoch, chosen by the host. It is wrapped once for each paired phone:
  `kek = HKDF-SHA256(X25519(mine, theirs), salt = sessionId, info = wrapContext)`, then
  `AES-256-GCM(kek, nonce, contentKey, aad = wrapContext)`.
  `wrapContext` is `braavo.relay.sealed.v1/wrap\n<epoch>\n<senderKeyId>\n<recipientKeyId>`.
- **Command key:** each phone encrypts its commands to the host with a pairwise key, `HKDF-SHA256(X25519(phone, host), salt = sessionId, info = "braavo.relay.sealed.v1/commands\n<epoch>\n<phoneKeyId>\n<hostKeyId>")`. The host therefore knows which verified phone sent each command, and one phone cannot pose as another.
- **Frame:** `AES-256-GCM(key, random 12-byte nonce, JSON(inner), aad = frameContext)`. Events use the epoch content key and commands use the sender's command key. `frameContext` is `braavo.relay.sealed.v1/frame\n<sessionId>\n<events|commands>\n<epoch>\n<kid>\n<ctr>`, where `kid` is the sender's key id.
- **Inner value:** after decrypting, the receiver checks the inner value with the existing schemas. Only content may travel sealed: commands must be `steer` or the sealed Yes `approve` (see "Sealed approval dialog"); events must not be `approval-request` or `status`, and may also be one of the two sealed-only events `approval-dialog` and `vouch`. Approve, reject, kill, lifecycle and approval routing stay as cleartext frames, so the server keeps recording and enforcing them.
- **Replay and revocation on receipt:** `ctr` starts at 1 for each epoch and sender and must rise. A receiver rejects every frame from an epoch older than its own current epoch: the host's from the moment it rotates, the phone's once it has opened the newest key frame. A revoked phone therefore cannot keep writing with its old key, even before another phone writes. A command in flight across a rotation is lost and must be sent again in the new epoch; the relay's 202 confirms buffering, not end-to-end receipt. A sender that loses its counter (for example after an app restart) must not start again at 1: it re-announces and the host starts a new epoch.
- **Trust:** a peer's agreement key is used only when its binding verifies against the identity key trusted for that exact key id. A key frame the relay injects or alters fails this check.
- **Who sent an event:** every phone of the epoch holds the content key, so opening a frame proves only that the sender is in the epoch. Events therefore carry a MAC per phone; see "Authenticated events".

## Wire frames
- `{"type":"sealed","v":1,"suite":"X25519-HKDF-SHA256-A256GCM","epoch","kid","ctr","nonce","ct"}`, in both directions. A command's `ct` is limited to 22,000 characters.
- `{"type":"sealed-key","v":1,"suite",...,"epoch","sender":{"keyId","agreementPub","binding"},"wraps":[{"keyId","nonce","ct"}]}`. The host sends it with up to 8 wraps. A companion sends it as a command with no wraps, to announce its own agreement key.

The schemas are strict, so any extra field is rejected and readable text cannot ride along next to the ciphertext. The relay re-serializes the parsed frame with its usual envelope (`sessionId`, `seq`, `ts`) added; clients remove those fields before strict parsing. It does not redact, decode or parse `ct`, which reaches the receiver unchanged. Companion event streams and polls, and the host command stream, deliver sealed frames only on opt-in (`include=sealed`) and only while the flag is on. A lost key frame or command returns 503 so the sender can retry; a key frame may already be buffered when 503 is returned, so a retry must resend the identical frame (same content key and wraps); a lost content event is best effort, like plaintext events. A sealed frame is never a Stop or an approval the server acts on: `kill`, `status` and approval routing ids stay as cleartext control frames.

## What the server still sees
Tenant, user, session, surface, direction, `seq`, `ts`, frame type, epoch, counter, sizes, key ids, public agreement keys and bindings, and the cleartext control frames.

## Rotation and revocation
The host starts a new epoch when a phone is revoked or paired, when the host restarts, and after a bound. It wraps the new key only for phones that are still paired. A revoked phone cannot open frames from later epochs.

## Contract vectors
`packages/api/src/modules/relay/__tests__/sealed-v1.json`. The client reference is `__tests__/sealed-reference.ts`, which is test-only. Every client must reproduce the agreement keys, the key-encryption key, the command key, the wrap and both frames byte for byte, and must verify both bindings.

## Sealed sessions (increment 2)
- **Host identity key:** the desktop or CLI host signs its agreement bindings with its executor key, the P-256 key already enrolled with proof of possession in `executor_credentials` and permanently revocable there (executor contract, `run/executor-contract.md`). A phone signs with its lasting key (`phone_installations`; until increment 4 it was the paired key). No new table. Both rules are in `media/caller-identity.ts`: an eligible owner; an executor unrevoked while `EXECUTOR_CONTRACT` is on; for a phone see "Increment 4". "Eligible owner" means a verified e-mail and the ADMIN or OWNER role, so a MEMBER cannot open a sealed session. If the executor contract is turned off or the owner loses eligibility, the host key no longer counts as live: no new key frame, no peer directory, no sealed frame either way. The host can then not rotate the epoch, so it must end the session instead of continuing (a revoked phone keeps the current epoch key until then).
- **Key ids on a sealed session** name the signing key: `executor.<computerId>.<keyId>` for the host and `phone.<installationId>.<keyId>` for a phone. No part may contain `.`; the computer id and both parts of a phone are lowercase UUIDs; the whole id is at most 200 characters.
- **Registration:** `POST /relay/sessions` with `"sealed": {"computerId", "keyId"}` (strict) and no `label` or `cwd` (400: they would be readable). The host key must be live, else 409. The answer carries `"sealed": true`, and `GET /relay/sessions` lists it. With the flag off the field is ignored as before (the session is plaintext and the answer has no `sealed`), so **a client that asked for a sealed session must refuse to send content unless the answer says `"sealed": true`**. Sealed mode is a field of the Redis session record, set at registration and never cleared.
- **Binding gate:** on a sealed session the relay admits a frame only if it comes from the right identity. Events: sender is the registered host kid, and a host key frame's binding verifies against the live host key and wraps only for live phones. Commands: sender is the live lasting key of a phone, sent in that phone's own login; a phone's key frame binding verifies against that key; a removed or signed-out phone's commands are refused at once. A sealed frame on a session without sealed mode is refused. A revoked host key stops all sealed frames of the session in both directions; positive host liveness is cached per process for at most 5 seconds. Every refusal is a 409 (codes: "Increment 4"). Clients still verify every binding themselves: the gate only keeps revoked and foreign keys out of the streams.
- **No downgrade:** on a sealed session, even after the flag is turned off, readable content is refused (409): `agent-turn`, `output`, `audit`, `panel-snapshot`, any other `approval-request` text, and `steer`. Plaintext commands other than `approve`, `reject` and `kill` are refused. What stays readable is what the server acts on: `status`, `approval-request` routing ids with the fixed text `Sealed approval: open it on your paired device` (or the protocol's content-free `command-review.v1` text), and `approve`, `reject`, `kill`.
- **Peer directory:** `GET /relay/sessions/:id/sealed-peers` (owner only, flag on, sealed session; `Cache-Control: private, no-store`) answers `{sessionId, host: {kid, publicKey}, phones: [{kid, publicKey}], you, now}`, public keys as uncompressed P-256 hex, phones newest first, at most 8. `now` is the server's time (ISO), the clock that also stamps `ts` on each command: the host measures the age of a command with these two and never with its own clock; without `now` (older server) the age is not known and nothing is refused for it. 409 once the host key is revoked. The host reads it at every epoch start and wraps for exactly these phones; the phone takes the host key from it.
- **Still readable metadata:** surface, the approval `kind` and `actionId` (and the ids in `approve`/`reject`), lifecycle state, plus everything listed under "What the server still sees". Clients must keep secrets out of `kind` and `actionId`.
- **Rollout:** the no-downgrade check needs every API instance to run this code (an older instance drops the `sealed` field when it reads the record). Turn the flag on only after the whole fleet runs it.
- **Load:** each sealed frame costs a read of the owner's live phones (three short queries), a content event also one of Redis. Per login and minute the relay takes 1,200 sealed content events, and 180 key frames, sealed commands and directory reads together (a removed phone keeps the id of its login, so it cannot use up what the computer needs). A login without an id is counted by its access token; each renewal gives it a new one, so it is bounded by the ceiling of its user only. All logins of a user together have ten times the bound of one, whatever number of logins or tokens they make: many at once can use up that ceiling, also for the computer. What one login is refused does not count there. Above either bound it answers 429 and stores nothing. Like the other limits, they do not apply while Redis is down (the relay cannot deliver then either). `kill`, `approve` and `reject` are not sealed frames and are not limited here.
- **Trust in the computer:** the phone learns the host key from the server, which could serve another key. So the phone does not use a computer key until the owner has approved it on the phone; see "Approving a computer".
- **Vectors:** `hostIdentityHex` is the vector host key in the served form; `sealedKidExamples` holds valid and invalid kids. The reference has `identityKeyFromHex`. The v1 frame vectors keep their original key ids (`host-key-1`, `phone-key-1`): the crypto is the same for any kid, but on a sealed session the relay accepts only sealed kids, so clients must bind with those.

## Increment 4: the session is bound to the lasting phone key

Why: a paired phone key counts for at most five minutes, because its pairing sessions end then. A sealed session needs a key that lives as long as the phone's login and dies with it. That key exists: `phone_installations` (`media/caller-identity.md`, "The phone's lasting key"). No migration, no new wire frame, no new cryptography.

**Key id.** A phone is `phone.<installationId>.<keyId>` (both lowercase UUIDs). It signs the unchanged agreement statement. The paired key (`device.…`) is no longer an identity of a sealed session: the relay refuses it with `409` and the code `LASTING_KEY_REQUIRED`, a computer never offers it to the owner, and a phone never signs with it. So there is one kind of phone and one rule for its life.

**Live** means, read from the database at every use and never cached: an eligible owner; the installation unrevoked; the paired key that vouched for it unrevoked; and the login it was enrolled in still there (`push_sessions`: same id, person and workspace, not expired). The computer asks from another login, so the login row stands in for the phone's token. Pairing sessions are not asked. `livePhoneKeys` in `media/caller-identity.ts` is this rule; `liveCallerKey` for `device`, `executor` and `phone` stays as it is, so approvals, reviews, signed Stop and model access live exactly as long as before.

| The phone was | What ends | When |
|---|---|---|
| removed in the phone app (on any phone of the account), or its paired key revoked, or the account closed, or the owner lost the role | the installation (or the owner's eligibility) | with that write |
| signed out | the login row (`/auth/logout`), also when the app could not remove its key | with that write |
| signed out by a new password | every login row of the person (while `RELAY_SEALED_ENVELOPE` is on) | with that write |
| replaced by a new key in the same login | the old installation | with that insert |
| removed on the computer | the computer's own list | before the computer's next frame with content or with a key |

**At once, not at the next renewal.** The relay cannot open a frame, but it knows which keys a content key was wrapped for:
1. *Writing:* a phone's frame needs its key live **and** the request in that key's own login.
2. *Reading:* `include=sealed` on the event stream and poll delivers sealed frames only to a login with a live lasting key. The look comes after the frames were read from the buffer: at every poll, and for every sealed frame of a stream. A refused poll says `"sealed": "refused"`, a refused stream sends the event `sealed-refused` once; readable control frames go on. `lastSeq` covers withheld frames, so once the refusal ends the phone reads again from 0. A stream delivers sealed frames for at most one hour after it was opened (`SEALED_STREAM_MAX_MS`), then it is refused and has to be opened again with a valid access token.
3. *What comes next:* with each admitted host key frame the relay notes its readers: one Redis set per session and epoch, key ids and one fixed member (an epoch starts with no reader, and an empty set would look like a lost one), only ever added to, written before the frame is published, kept for an hour (the key frame is repeated every 20 minutes). A content frame is taken only while the note is there and every reader in it is live. The computer then reads the phones again, starts a new epoch without the lost phone and sends that event again. A frame that passed this check just before the removal can still be stored; rule 2 keeps it from the removed phone.
4. *Acting:* the command queue is replayed to a computer that reconnects, so a message can be older than the removal. Before the computer acts on **any** sealed command, message or Yes, it reads the phones again. A phone that is gone counts for nothing, and when the list cannot be read (two attempts) the command is not carried out. With `spawn --bridge` a message may still wait behind a write that the program has not taken: right before such a message is written the phones are read once more, and without a yes in 3 seconds it is recorded as `refused_phone` and not written. A Yes then leaves its question open and is looked at again with the next regular look; a No that arrives during the look wins.

**Refusals of a sealed frame** are `409` with a code, so that nobody loops:

| Code | Meaning | What the computer or phone does |
|---|---|---|
| `SEALED_READERS_CHANGED` | a reader of this epoch, or a phone a key frame wraps for, is no longer live, or the note is gone | reads the phones, starts a new epoch also when the list looks unchanged, sends once more; after a second refusal nothing more is sent for 5 seconds. A question asked in that time still goes out by its ids, and its text follows with the next epoch |
| `LASTING_KEY_REQUIRED` | the sender is a paired key | nothing; see "Old and new beside each other" |
| none (`refused`) | everything else, for example this computer's key is no longer live | `sealed-peers` answers 409 as well: the computer ends sealing |

When Redis cannot be read the answer is `503`, never `202`.

**No inheritance.** Another key is another installation id and so another key id: the owner has to allow it on the computer by its letters again. Entries of paired keys in a computer's list are ignored.

**Old and new beside each other** (`sealed-peers` answers a new field `you`: the key id of the calling login's live lasting key, or `null`):

| Pair | What happens |
|---|---|
| old phone, new server | its announcement is refused (`LASTING_KEY_REQUIRED`); it shows no content and stays "not joined" |
| new phone, old server | no `you` in the answer: the phone says that this server is too old for it and signs nothing |
| new phone, new server, key not known there | `you` is `null`: the phone says that it has to be connected again |
| new computer, old server | no `you`: the computer says so once and lets no phone in; Stop and No go on |
| old computer, new server | works; after a removal its frames are refused until its own look (at most 30 seconds) starts a new epoch |

None of them ever falls back to readable content: that stays refused by the relay and by both ends.

**The phone's native key** gets a third text beside its two: the agreement statement for its own `phone.<installationId>.<keyId>`, nothing else. It asks for no fingerprint, so the phone joins a later epoch of a session the owner opened by itself. The fingerprint was given once, when the paired key vouched for it; it works only while the phone is unlocked. Enrollment and removal (`/media/phone-installations`) and the list of one's own installations (`GET /media/caller-grants/installations`: a lost phone is removed by its id) are therefore also open while `RELAY_SEALED_ENVELOPE` is on. Enrollment still needs a live pairing and the approval of the paired key; it grants no model access.

**A sealed Yes** has the strength of the readable Yes of an ordinary relay session (a signed-in, unlocked phone), plus: which allowed phone, and to which text. It is no signed approval: paired approvals keep asking for the paired key and a fingerprint.

**Not covered:** a phone keeps what it already showed. A lost phone that nobody removes stays live until its login ends (at most 7 days after its last refresh). Signing out on another device ends this phone's refresh token, not its login row: it can go on until its access token runs out (a stream it opened before: at most one hour). When the server cannot renew the login row during a refresh, the new token carries no login id: the phone loses the session and has to sign in again, and its key stays in the list until the row ends, though nobody can use it. At most the 8 newest live phones take part.

## Client contract (increment 3)

The relay cannot check anything in this section: it holds no key. Every client must.

### Authenticated events
The plaintext of every sealed **event** frame is `{"p": "<JSON text of the inner event>", "m": {"<phone kid>": "<MAC>"}}` with one entry for each phone the host has accepted in this epoch.
- `authKey = HKDF-SHA256(X25519(host, phone), salt = sessionId, info = "braavo.relay.sealed.v1/event-auth\n<epoch>\n<hostKid>\n<phoneKid>")`
- `digest = SHA-256(frameContext + "\n" + p)`, with the frame's own `frameContext` (direction `events`)
- `MAC = base64url(first 16 bytes of HMAC-SHA256(authKey, digest))`

A phone shows an event only when its own MAC is right. A frame without one is not an error: it is kept aside (bounded), is never shown and never moves the counter. Otherwise a sibling phone could speak as the host, or block it by sending a high counter. Sealed commands do not use this envelope; their key is already pairwise.

### Late joiners: `vouch`
Events sent before a phone was accepted carry no MAC for it. After the host accepts a phone, it publishes the key frame again (same epoch, same content key, all wraps) and then the inner event `{"type":"vouch","frames":[{"ctr","digest"}]}` for at most the last 250 events, the relay's buffer length. The phone then shows the kept frames that match both `ctr` and `digest`, each once, oldest first.

### Join and rotation
1. The host registers the sealed session, reads `sealed-peers`, starts epoch N and publishes its key frame with **no** wraps.
2. A phone opts in (`include=sealed`), reads the key frame, checks the host's binding against the computer key the owner approved, makes a fresh X25519 key for (session, N), binds it with its lasting key (increment 4) and posts its own key frame as a command.
3. The host checks that binding against the phone key it holds for that kid, and publishes the key frame again with a wrap for every phone accepted in N, then the vouch.
4. The host repeats its current key frame at least every 50 events or 20 minutes, because the relay keeps only the last 250. A repeated frame has the same epoch, sender and content key; wraps may be added.
5. The host reads `sealed-peers` every 30 seconds, not only at an epoch start. The list can take a phone away, never let one in: a phone reads only after the owner allowed its fingerprint **on the computer** (kid and key are kept there; another key under an allowed kid is not let in). When the read answers 409 the host stops sealing, but keeps its command stream open: a readable `kill` or `reject` still counts. A long-running host asks again later with a new epoch. Only the command stream itself says that a session is over: a 404 of `sealed-peers` can also mean that the switch was turned off. When the read fails in any other way the host goes on with the last list and still applies what the owner removed on the computer. The host opens the command stream before its first key frame is accepted and repeats a failed start with a growing pause, so Stop never waits for sealing.
6. An accepted phone that announces again in the same epoch with a **new** agreement key (the app was restarted and lost its counter) is accepted by step 3 without a new epoch: its command key is new, so its counter starts again. An agreement key the host has already replaced is ignored for good, so an old announcement cannot be replayed. After 32 such rejoins the next one waits for a new epoch.
7. A new epoch starts when a phone leaves the list or is no longer allowed on the computer, when the host restarts, after 24 hours and after 1,000,000 events. A phone that is new to the owner does not need one. Epoch number = the higher of (last + 1) and (whole seconds since 2026-01-01 UTC), so a host that restarted and forgot its last number still starts higher.
8. A phone that sees a host key frame with a higher epoch and a good binding forgets the old epoch and starts again at step 2. It ignores a lower epoch. The owner's tap opens the session; the lasting key asks for no fingerprint, so the phone joins later epochs of that session by itself. Among buffered key frames it answers only the newest.
9. In a new epoch the host sends the dialogs of its open approvals (the newest 20) again, sealed, so a phone that joins can still answer them. A sealed Yes counts only while the phone that gave it is still allowed.
10. A phone remembers which sessions were sealed (the last 40 of an account). When the server later lists one of them as an ordinary session, the phone keeps treating it as sealed and shows no readable content.

### Sealed approval dialog
The relay carries `approval-request` with the real `actionId` and `kind` and the fixed placeholder text. The text itself travels as the sealed inner event `{"type":"approval-dialog","actionId","kind","dialogText"}`. A phone offers **Approve** only when it holds an authenticated dialog whose `actionId` and `kind` both equal the readable ones; until then it offers only **Reject**. A second dialog with the same `actionId` and another text is refused, and Approve stays unavailable. `approve`, `reject` and `kill` stay readable, so the server records and enforces them as before.

For a **Yes** the phone also sends the sealed command `{"type":"approve","actionId","dialog"}` with `dialog = base64url(SHA-256(UTF-8 dialogText))`. The host acts only when both have arrived, in any order: the sealed one proves which phone said yes to which text, the readable one proves that the server recorded it. A readable `approve` alone does nothing, and neither does a sealed one for another text. A readable `reject` or `kill` always counts: a forged one can only stop work. The host drops a readable `steer`.

### Inner types
Events: `agent-turn`, `output`, `audit`, `panel-snapshot`, `turn` and `command-receipt` as in the readable protocol (relay commands v2; both are filled with a `pad` of zeros to 400 characters, measured as they are sealed (a string inside JSON), so their size tells nothing), plus `approval-dialog` and `vouch`. Commands: `steer` (with the optional `commandId` and `turnId` of relay commands v2; the clients allow at most 4,000 characters) and `approve` as above.

### Approving a computer
Before a phone announces a key to a computer it has not seen, the owner approves that computer on the phone. Both sides show the fingerprint of the computer's identity key, and the owner compares them. `fingerprint = the first 20 hex digits of SHA-256(lowercase public key hex, as ASCII), upper case, in groups of four`. The phone stores kid and key in its secure storage. A different key under an approved kid is refused, never asked about again silently; a new kid is a new computer and is asked. The server takes no part in this decision and cannot stand in for it: it is the party the check protects against.

### What stays open
- **Do not switch this on yet.** The session is bound to the lasting key of a phone (increment 4), so it no longer ends after five minutes. Still missing: phone and computer apps with increment 4 in the owners' hands (older ones are refused, not carried along), a released phone build with the step that enrolls the lasting key, and the evidence below.
- The relay (or anyone with the owner's login) can still drop or delay frames, so it can hold a Yes back, and it can stop work with a forged `reject` or `kill`. It cannot make a Yes.
- The host authenticates to phones with a pairwise key, so a phone cannot prove to a third party what the host said.
- Device (H) and live (L) evidence.
