# Executor contract v1 (BRA-428 G21, MOB-04)

OFF. Requires `RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS` and `EXECUTOR_CONTRACT`
all `true` (and `WORK_SESSIONS` for any attempt to be current). Synthetic tests
only; no device, live or usability evidence. This file is the contract the
desktop and CLI daemon clients and BIL-02's signed-spend verifier build on.

Versions: the executor statements are version 1. The **dispatch proof** and the
**supervised effect input** are version 2 (BIL-02); version 1 of either is
refused on both sides, never read as version 2.

## Identity

An executor is a desktop or CLI daemon ("computer") holding a P-256 key.
`executor_credentials` binds `computer_id` and `key_id` to one tenant and user.

- **Computer id is derived, never chosen**:
  `computerIdFor({tenantId, userId}, publicKey)` = first 16 bytes of
  `sha256(JSON["braavo.executor", 1, "computer-id", tenantId, userId, publicKeyHex])`
  with the UUID version nibble set to 8 and the variant to `10xx`, lowercase.
  The daemon computes it locally after it learns `tenantId` and `userId` from
  its owner session. Enrollment with any other id is refused before a lookup,
  so a failed enrollment can no longer reveal that a random id is enrolled in
  another tenant. Two tenants can only collide by enrolling the same key,
  which needs its private half. A new key is a new computer.
- **Enrollment** is proof of possession for the server-authenticated owner
  (verified email, tenant role ADMIN or OWNER; `actor` from the access token,
  never the body). **Revocation** is permanent, runs at read committed, ends
  every live assignment of that computer and leaves its unsettled effects
  unknown.

- **Enrollment code** (EK1-06, `ENROLLMENT_CODE`, off): an access token alone
  enrolls nothing. After the signature is checked, `POST /enroll` without a code
  answers `409 {"error":"code_required"}`, with a wrong, spent or expired one
  `409 {"error":"code_invalid"}`. `POST /enroll/code` `{computerId, publicKey}`
  mails 8 digits to the verified address (`202 {"expiresInSeconds":600}`, 404
  while off, 429 when in the last 60 minutes five mails went to one key, five to one
  login (all logins without an id count as one) or fifteen to one person. One
  login can count with its id and without, ten in all at any moment, and so
  leaves a whole key's worth for the others. In any 24 hours ten go to one login
  and thirty to one person, by the same rule; a mail that may have left counts,
  a refused one does not). A code belongs to one public key, works once and ends
  after five tries; a new one replaces it. The key is not refused by
  these answers: send the same enrollment again with `code` and a new
  `issuedAtMs` and signature. `code` is not part of the signed text. It lives in
  Redis as an HMAC; without Redis or e-mail nothing can be enrolled.

Every executor statement is ES256 (IEEE P1363 r||s, base64url, no padding) over
the exact JSON array built by `statement.*` in `executor-contract.ts`:
`["braavo.executor", 1, "ES256", <op>, tenantId, userId, ...]`. No whitespace,
lowercase UUIDs (uppercase is rejected, not normalised), `issuedAtMs` at most
30 s old and 5 s ahead. Replay is also closed in the database (enroll by
computer, claim by attempt, report by sequence, settle by effect). `fetch`
(MOB-04 c) is a read; its one use is recorded in Redis.

| op | Signed fields after tenant, user |
|---|---|
| `enroll` | computerId, keyId, publicKey, issuedAtMs, then `app` only when the body has it |
| `claim` | computerId, keyId, connectionId, runId, stepId, attempt (ISO 8601 ms), sessionId, revision, issuedAtMs |
| `report` | computerId, keyId, connectionId, assignmentId, sequence, event (`running` or `end`), issuedAtMs |
| `settle` | computerId, keyId, connectionId, assignmentId, effectId, effectHash, outcome, resultHash, issuedAtMs |
| `fetch` | computerId, keyId, connectionId, assignmentId, issuedAtMs |

Example `fetch` signing input (one line, numbers unquoted):
`["braavo.executor",1,"ES256","fetch","<tenantId>","<userId>","<computerId>","<keyId>","<connectionId>","<assignmentId>",1766361600000]`.

## HTTP transport

Base `/api/v1/executor/v1`. Every request carries the owner's access token
(`Authorization: Bearer`). 404 while the contract is off (before
authentication). Refusals are one generic `409 {"error":"refused"}`; nothing
distinguishes "no such computer", "other tenant", "bad signature" or "lost
race". All responses are `Cache-Control: private, no-store`. Rate limit 600
per minute per user, shared by all of that user's computers.

| Method and path | Body / query | Answer |
|---|---|---|
| `POST /enroll` | `{computerId, keyId, publicKey, issuedAtMs, app?, code?, signature}`; `app` (EK1-06): `desktop` or `cli`, stored as signed. A server without EK1-06 refuses the field: deploy it before a client that sends it | `201 {computerId, keyId}` |
| `DELETE /computers/:computerId` | none | `200 {status:"revoked"}`, `503` + `Retry-After: 1` on `conflict` (call again), else 409 |
| `GET /computers`, `PATCH /computers/:computerId` (`COMPUTER_TARGET`, KOD-02) | see `computer-target.md` | the owner's own computers and their names; 404 while the switch is off |
| `GET /offers[?runId=]` | none | `200 {offers:[{runId, stepId, attempt, sessionId, revision, about:{task, step, effect:{app, op}\|null}}]}`: the owner's running steps configured for a computer and not yet claimed, every value from server state. `about` is for the owner to read before starting the step: it is not signed, and never carries the text or the point. `effect` is null for a step that is no supervised effect |
| `POST /claims` | `{runId, stepId, computerId, keyId, connectionId, issuedAtMs, signature}` | `201 {assignmentId}`. The verified binding is the server's current offer for that step; sign exactly the offer you read |
| `POST /reports` | signed `report` body | `200 {ok:true}`. Sequence 1 acknowledges; then heartbeat `running` with sequence+1 about every 5 s. The lease is 15 s; a lapsed lease is never renewed and the attempt cannot be claimed again |
| `POST /power` | signed `power` body `{v:1, assignmentId, event:"sleep"\|"wake", computerId, keyId, connectionId, issuedAtMs, signature}` | `200 {ok:true}`; 404 unless `COMPUTER_SLEEP_EVENTS` (MOB-05, "Sleep and wake" below) |
| `GET /assignments/:id/effect?computerId=` (`EXECUTION_GRANTS` off) | none | `204` until the server dispatched; then `200` work (below) while the effect is unknown and the assignment live |
| `GET /assignments/:id/effect?computerId=&keyId=&connectionId=&issuedAtMs=&signature=` (`EXECUTION_GRANTS` on, MOB-04 b, c) | the signed `fetch` statement as query values (`issuedAtMs` a decimal string without leading zeros), exactly these five and no other parameter (anything else answers `204`) | As above, but only with a fresh `fetch` signature by the enrolled key of `computerId` for the `connectionId` the claim signed and this assignment; a bare, forged, stale or other connection's request gets `204` and consumes nothing. The reply stays `204` until the owner's phone-approved execution grant for this effect is consumed once for this computer and connection; the work then carries `grant:{approvalId, startBy, startWithinMs}`. A query without a valid lowercase `computerId` is 409 |
| `POST /assignments/:id/grant` (MOB-04 c) | header `X-Braavo-Pairing-Handle` of the owner pairing session (side `owner`); body exactly `{relaySessionId, surface:"desktop"\|"cli", requestId, deviceId, keyId, challengeHash}`, and for a supervised `type`, `key` or `scroll` also `target:{appName, windowId, windowTitle, field:{role, label}\|null}` (`execution-grant.md`, "Readable review") | `201 {approvalId, effectId, phone:{deviceId, keyId}, review?}`: the run.executor.effect.v1 grant for this assignment's dispatched unknown effect was sent to the owner session's one verified phone. The handle is read only over HTTPS, with no query string in the URL and exactly one `Authorization: Bearer` header (`device-pairing/handle.ts`); otherwise the answer is a plain 409. The grant's approval anchor run is never executable (no resume, retry or redelivery). 404 while the executor contract is off and 401 without the access token, as every route; 409 for the execution grant flags off, no pairing executor, a missing or phone-side handle, a phone that does not match, zero or two phones, no dispatched unknown effect, a live grant already sent for this assignment, a used `requestId`, an inactive relay host or any other refusal. A supervised text, key or scroll without `target`: `409 {error:"update_required", message}`; from `surface:"cli"`: `409 {error:"desktop_required", message}`. Any other step that is not a remote command, from `surface:"cli"`: `409 {error:"not_a_remote_command", message}` (EK2-04) |
| `POST /settlements` | signed `settle` body | `200` settlement readback |
| `GET /effects?runId=` | none | `200 {effects:[readback]}`: the owner's unsettled effects of that run (EK2-04) |
| `GET /effects/:effectId` | none | `200` readback, `404` |
| `POST /effects/:effectId/abandon` | `{effectHash}` | `200 {status:"abandoned", ...}` |
| `GET /stalls[?computerId=]` | none | `200 {observedAt, pollMs, truncated, stalls:[...]}`; the owner's stuck computer turns, 404 unless `COMPUTER_STALL_EVENTS` (BIL-01 p, `docs/computer-stall-events.md`) |

Work (`GET .../effect`):
`{status:"unknown", effectId, effectHash, assignmentId, computerId, runId, stepId, attempt, sessionId, dispatchedAt, step:{stepIndex, name, input}, proof?, grant?}`.

With `EXECUTION_GRANTS` on (MOB-04 b, c, `execution-gate.ts`):

- `grant.startWithinMs` is the binding limit: `startBy` minus the database
  clock when the reply was built (always > 0). The computer must not begin
  the effect at or after (the moment it sent the request + `startWithinMs`),
  measured on its own monotonic clock, so its wall-clock skew does not
  matter. `grant.startBy` is the same limit as an ISO 8601 instant of the
  **database** clock, for logs and display only; never compare it with the
  computer's wall clock. Too late: do nothing and do not settle; give the
  step back (duty 4). A computer that finds this out only at the start itself, and
  is certain that nothing ran, may settle `failed`.
- A repeated read by the same connection after a lost reply (with a new
  `fetch` signature) gets the same work under the already consumed grant
  (never a second consumption), never later than one lease length (15 s)
  after the consumption.
- `POST /settlements` is refused unless such a consumed grant binds exactly
  that effect (id, hash, assignment, computer, attempt), and the worker
  treats a settled result without one as unknown, never success.
- The grant is asked for by the owner's host with `POST /assignments/:id/grant`
  once the effect read keeps answering `204`. The server creates the grant's
  approval anchor run (`pex_<uuid>`, `WAITING_APPROVAL`, deadline 5 min,
  same company and pipeline as the executing run) and closes it
  (`CANCELLED`) when the grant is consumed, refused, rejected or revoked, or
  at the owner's next ask after its deadline passed.
- The separate run-worker process (`worker.ts`) configures the same
  `aicos_pairing` executor as the API (`PAIRING_DATABASE_URL`) and refuses to
  start without it, so a settled result can be bound there too.

Readback: `{status:"settled", outcome:"succeeded"|"failed", resultHash, settledAt, ...}`,
`{status:"unknown", ...}` or `{status:"abandoned", settledAt, ...}`. Only
`settled` + `succeeded` is success. `unknown` and `abandoned` are never success,
never a failure report and never permission to retry the same effect.

## Sleep and wake (MOB-05)

OFF unless `COMPUTER_SLEEP_EVENTS=true` on top of the contract. Signed text:
`["braavo.executor",1,"ES256","power",tenantId,userId,computerId,keyId,connectionId,v,assignmentId,event,issuedAtMs]`,
`v` = 1.

- `sleep` is accepted only for the live, acknowledged assignment of that computer and connection. With no effect
  dispatched it also ends the lease at once: the server dispatches nothing to a sleeping computer, and after waking
  neither the lease nor an approval asked under it can be used. A dispatched effect stays unknown until it is settled.
- `wake` is accepted only from the same computer and connection for an assignment that said `sleep`. It revives nothing.
- A repeat of the same signed event changes nothing. Both are facts for display, never permission.
- `GET /runs/:id` then answers `executionHost:"unknown"` with
  `computerAsleep:{runId, stepId, startedAt, computer, since}` while the step of that assignment is the running one, until
  the wake arrives, the computer is revoked or the same computer gets a new lease. `since` is the server's clock, `computer` the last
  12 characters of the computer id. Never "working" meanwhile. A computer that could not say it (lid closed without a
  network, battery empty) simply stays unknown.

## Daemon client duties (desktop and CLI)

1. Generate a P-256 key in the OS key store; never export the private half.
   Derive `computerId`; enroll once. Keep `keyId` stable per key.
2. Use a fresh random `connectionId` (lowercase UUID) per process start.
3. Poll `GET /offers`. Claim only an offer the user has started on this
   computer; sign the exact offer values. One computer per attempt, never
   reassigned; a lost race is a 409.
4. Report sequence 1 at once, then heartbeat. Stop heartbeating (or send
   `end`) only after settling, or when this computer will never start the
   effect (refused, no approval in time, stopped by its user). In that case it
   sends `end`, reads the effect from `GET /effects?runId=` and abandons it as
   its owner, so the step ends at once instead of blocking its run. If the
   server had not dispatched yet there is no effect to abandon: the step then
   ends when its time to be claimed is over, as unclaimed. Never after
   the effect may have started. `end` is sent again until it is answered; before
   that an empty list proves nothing.
5. Poll the effect. Execute only the received `step` snapshot, at most once
   per `effectId` (persist the settled ids locally). Do not recompute
   `effectHash`; treat it as an opaque id to sign. With `EXECUTION_GRANTS`
   on, sign a fresh `fetch` statement for every poll; while it answers `204`
   after the dispatch, the owner's host asks once for the phone grant
   (`POST /assignments/:id/grant`, owner pairing handle, a random
   `requestId`) and keeps polling. An ask whose reply was lost is repeated with
   the **same** `requestId` only: the id is used up when a grant was sent and
   free again when none was, so a repeat never prompts twice. For a supervised
   text, key or scroll the ask names the `target`, the host shows its user the
   returned `review`, and does the step only if the released step and the place
   in front are still exactly those. Without that answer it must not act. Then honour `grant.startBy` and
   `grant.startWithinMs` as above.
   While a global Stop or an agent lock covers the run (ONY-05) the server refuses
   the claim, the dispatch, the release of the work and the question to the
   phone with the same generic answers; `end`, settle and abandon still work.
   The same holds for a run that began by itself while its owner has no Team seat (EK4-04, `scheduled-host.md`).
6. Settle with the signed `settle` statement over the server `effectHash`.
   A timeout or transport error is resolved by reading back, never by
   executing again. A resent settlement is safe (once-only).
7. Never settle with the reserved abandon hash
   `sha256("braavo.execution-effect.abandoned.v1")`; it is refused.

## Dispatch proof (verification key distribution)

Version 2. When the operator configures a platform dispatch key, a work answer
released under a consumed execution grant carries
`proof = {version:2, alg:"ES256", kid, stepDigest, issuedAtMs, expiresAtMs, signature}`
signed by the platform over
`["braavo.executor-dispatch", 2, "ES256", kid, tenantId, userId, computerId, assignmentId, effectId, effectHash, runId, stepId, attempt, sessionId, stepDigest, grantApprovalId, startWithinMs, issuedAtMs, expiresAtMs]`
with `stepDigest = sha256(canonical({stepIndex, name, input}))` (sorted keys,
no whitespace, `canonical` in `executor-contract.ts`),
`grantApprovalId = grant.approvalId`, `startWithinMs = grant.startWithinMs` and
`expiresAtMs = issuedAtMs + min(60000, startWithinMs)`.

- **Why the grant is named in the signed text** and not only checked before
  signing: both hold. The gate (`releaseAssignedWork`) is the only caller of
  `signDispatch` and calls it after the consumption, so nothing is signed
  without a consumed grant. Naming the grant and its start window lets the
  executor see that itself: a server front without the signing key can
  neither attach a grant to signed work nor stretch the time to start it.
- With `EXECUTION_GRANTS` off no proof is ever issued, so an executor that
  requires one does nothing.
- **Old and new together.** An executor that knows only version 1 rebuilds
  the version 1 text, so a version 2 signature fails there ("bad dispatch
  signature") and it does nothing. An executor of version 2 refuses a proof
  whose `version` is not exactly 2 before it checks the signature, and says
  that the dispatch has another version. No side falls back.
- **Test vectors**: `__tests__/fixtures/dispatch-proof.v2.json`, made with a
  throwaway key. `accepted` holds the work answer, the exact signed text and
  the canonical step; `refused` holds answers every executor must refuse at
  `nowMs`. Executors copy the file byte for byte into their own tests.

- Server key: `EXECUTOR_DISPATCH_KEY` (P-256 PKCS#8, base64url) and
  `EXECUTOR_DISPATCH_KID` (`[A-Za-z0-9_.-]{1,64}`). Absent or invalid: no
  proof is issued and the work answer has no `proof`.
- Distribution: the public key is **pinned in the desktop and CLI release
  build**, keyed by `kid` (raw uncompressed point, hex `04…`, the same encoding
  as `executor_credentials.public_key`). It is never fetched from the API at
  run time (that would trust the channel it is meant to check). Rotation:
  ship the new `kid` in a release, then switch the server; keep the old `kid`
  pinned for one release.
- Executors verify before acting: `proof.version` is 2; `grant` present with
  `startWithinMs > 0`; known pinned `kid`; signature; `tenantId`,
  `userId` and `computerId` equal their own enrollment; `assignmentId` is
  their own claim; `now <= expiresAtMs` and `issuedAtMs` not more than 5 s
  ahead; `stepDigest` equals the digest of the received `step`; `effectId`
  not already settled locally. Any failure: do nothing and do not settle.
- Domain separated from executor statements, pairing, paired reviews,
  decision receipts and every other signed text.

## BIL-02 signed-spend verifier (desktop)

`production_spend_verifier()` in desktop `src-tauri/src/lib.rs` becomes a
verifier of the dispatch proof above plus a field match:

- The work's `step.input` for a supervised native effect is the JSON object
  of "Supervised effect input" below. The verifier requires `kind` and `v`,
  and requires `approvalId`, `actionHash`, `app`, `op`, `x`, `y`, `value`
  of the `EffectInput` to equal the snapshot's exactly (where the snapshot has
  no approval: the signed `grant.approvalId` and `v1:` + `effectHash`). The webview never
  names a picture: `pngSha256` is taken from the signed snapshot alone and
  must equal the hash native code made of its own unspent preview, before the
  pointer moves.
  `control_id` stays local (the live desktop control session) and is not in
  the proof.
- The permit TTL is `min(ttl_ms, expiresAtMs - now, PERMIT_MAX_SECS)`.
- The permit's one-use key is `effectId`; the settled-id ledger records it.
- After the native attempt the desktop settles with `succeeded` (applied),
  `failed` (not applied) and, for `uncertain`, does **not** settle: the
  effect stays unknown and the owner may abandon it.
- The phone approval is not trusted by the desktop directly: the server only
  releases the work after MOB-02's executor-bound execution grant, bound to
  `effectId` and `effectHash`, is consumed once (MOB-04 b, behind
  `EXECUTION_GRANTS`). The
  desktop's trust anchor is the pinned dispatch key alone.

## Supervised effect input (`computer.effect`, version 2)

Exactly these keys, all present:
`{"kind":"computer.effect","v":2,"approvalId","actionHash","app","op","x","y","value","pngSha256"}`

| Field | Rule |
|---|---|
| `approvalId`, `actionHash` | click: the approval that showed its picture; `actionHash` is `v1:` + 64 lowercase hex. Everything else: null, because it is read and approved in the execution grant (`execution-grant.md`, "Readable review") |
| `op` | `click`, `type`, `key` or `scroll` |
| `x`, `y` | whole points in the window for `click` and `scroll`; null for `type` and `key` |
| `value` | never empty, no half of a surrogate pair (it could not be hashed the same on both sides). `type`: the text; one with a control character other than Tab, LF and CR, a private-use character or a noncharacter is never offered, dispatched or released. `key`: one combination, the modifiers it has in the order `cmd+ctrl+alt+shift+`, then one key; launcher, force quit, lock and log out are refused. `scroll`: `dx,dy`, whole numbers from -5000 to 5000, not both 0. `click`: the decimal **preview revision** the picture was taken under. It is only meaningful in the control session that made it: a host starts each session at another number, so it is no small counter (up to 16 digits) |
| `pngSha256` | click: SHA-256 (64 lowercase hex) of the redacted PNG the phone showed. Everything else: null |

Version 1 had no `v` and no `pngSha256`. Any object with
`kind: "computer.effect"` in another form is refused: the worker fails the step at once
("not in the current form"), `dispatchEffect` creates no effect, and executors
refuse to run it. `type`, `key` and `scroll` are refused in the same way while
`EXECUTION_GRANTS` is off, because nobody would be shown what they do, and when
the text is longer than 8192 bytes as JSON. Steps of another `kind` are not affected,
except `computer.remote-exec` ("Remote command input").

Who makes the picture hash, and where it is checked:

1. **Made** by the native code of the desktop, over the exact bytes of the
   redacted PNG it encoded itself. A web view never supplies it.
2. It goes into the signed `computer.click.v1` review; the frame deposit takes
   only bytes with that hash (`agent/approval-frame.md`), so the phone shows
   that picture and signs its hash.
3. The **platform** compares the step with that review (`effectReviewed`,
   `effect-input.ts`): the owner's unrevoked, unexpired, APPROVED, unspent
   click approval with the step's `actionHash`, the same app, point, preview revision and
   picture, and an assignment on the same computer. Checked before the phone
   is asked for the execution grant, and again inside the transaction that
   consumes that grant, with the click approval's row locked: a revoke is seen
   or waits. A mismatch answers `409` and `204` and spends nothing. One approval
   serves only one effect with a consumed grant: a retry after that needs a new
   approval.
4. The **desktop** compares the signed `pngSha256` with the hash of the preview it kept
   for that revision, before the button goes down.

The review expires with its preview (at most 60 s after the capture), and the
work must be released before that.

## Remote command input (`computer.remote-exec`, EK2-04)

One ssh or docker command that the owner's own computer runs. Exactly these keys:

`{"kind":"computer.remote-exec","remote","target","operations","command"}`

| Field | Rule |
|---|---|
| `remote` | `ssh` or `docker` |
| `target` | 1 to 300 characters. ssh: the accepted flags (`-T -q -4 -6 -p <port> -l <user>`) and `[user@]host`. docker: the container of an `exec`, the image of a `run`. Exactly as the command names it |
| `operations` | 1 to 20 texts of 1 to 4000 characters: what is asked for, as the executor's own command check compares it with `command`: one of them is the remote command (ssh) or the whole command (docker), without quotes. None is blank |
| `command` | 1 to 4000 characters, the whole command. `ssh <target> <command>`, `docker exec <target> <command>` or `docker run <target> <command>`; no quotes up to the target, where the phone looks for it |

The words of a command are bare (`A-Z a-z 0-9 _ @ % + = : , . / -`) or plainly quoted
(`'...'`, or `"..."` without `$`, a backtick or a backslash). No comment, operator, redirect,
wildcard or substitution. docker: no word holds a space. ssh: the server's shell reads the
words again without these quotes, so `ssh host rm "/a b"` would remove `/a` and `b`; a quote
with a meaning may only enclose the whole remote command (`ssh host 'ls *.log'`), and then
the phone shows exactly what that shell gets. The examples both repositories test are in
`__tests__/fixtures/remote-command.v1.json`.

Every text is printable ASCII (space to `~`): nothing hidden, reversed or line-ending
can make a phone show another command than the one that runs. In any other form,
and while `EXECUTION_GRANTS` is off, the worker fails the step at once and
`dispatchEffect` creates no effect (`remote-input.ts`). A step gets this input as the
input of its run (first step) or as the output of the step before it, when that output is
this object: the text of one, as a model writes it, is refused; its configuration has `executionHost: "computer"`.

The phone reads the command in the execution grant (`execution-grant.md`,
"Readable review of a command"). The computer checks the command again by its own,
stricter rules and runs it only on a target its user named there. Such a step is not
rerun by itself (`409`): a rerun would hand the command to a model. People who may
read the run can read the command in it, as with every other step input: it must
hold no password.

## Proposed by an agent (`COMPUTER_ACTIONS`)

This is who writes the supervised steps. Switch `COMPUTER_ACTIONS`, default off;
it also needs `EXECUTION_GRANTS` and everything that needs. Either off: no tool, no
proposal, and an open proposal cannot be claimed, dispatched or released.

**Who allows it.** A person allows one step of a pipeline up to 20 apps, and if
wanted one exact window title and one of their own enrolled computers:
`GET/PUT /pipelines/:id/computer-scope` (`computer-scope.ts`, the card
on the pipeline page). It is stored in the pipeline's `config` under the
person's own id, never in `steps`, which imports, templates and other members
write. It counts only for runs that person owns. Only an owner or admin with a
verified e-mail can allow one; anybody can take their own back.
The permission is for the step as that person read it: a digest of the step (name, agent
role, `config`, parallel, memory keys), of its agent (id, name, role, instructions, tools,
model and its mode, token limit, autonomy) and of the company's name (it stands in the prompt)
is stored with it. `GET` gives the digest as `definition` and all it covers as `reads`, which the
card shows; `PUT` must send it back (another one: 409). When anything of it changes, the
permission counts for nothing: no tool, no new proposal, and what waits ends (`changed`).
`GET` then says `changed: true` and the card tells the owner, who reads the step and saves
again; a run that starts meanwhile logs `computer_action.step_changed`. What earlier steps and
tools hand to the step is data, fenced as foreign, and can change without this.
Three more things end it for one run (`computer_action.not_offered`, or the answer `steered`):
a handoff to another model (for the attempt that goes on there); an attempt that does not run the stored definition, or a resumed one
that did not begin with it or went on without the tool in between (`computer_action.offered` is the only
line about that step; one `step_changed` or `not_offered` ends it for good); and text
that somebody other than the owner wrote to the running step (steering, chat, an answer to its
question). The tenant's own model provider is not part of the digest: only who may change the
AI settings (`settings:ai-config`) can change it. No other answer of the API carries `computerScopes`
(`public-pipeline.ts`), nor the window and computer of a proposal run (`publicRun`). A step whose
name is not unique, or that runs on the computer itself, has no scope. A webhook
template install writes `config` without the lock of this route and can bring back
a scope that was removed at the same moment; every action still needs its own yes.

**What the agent has.** One tool, `computer_action`, for that step only
(`computer-proposal.ts`): one click, text, key or scroll in one app of the scope.
It proposes and never approves. The answer is one of a fixed set of words
(`answers`); a no, an expiry and a Stop are results, not errors, and nothing the
screen, the phone or the computer says is repeated to the agent. The same refused
question is not asked again in that attempt, and after three refusals none is.

**What is written.** Each proposal is a run of its own (`pca_<uuid>`) with one
step, because a grant is consumed only for the one running step of its run and the
agent's own step is running already. The server writes the version 2 input; the
marker in the run's input names the asking run, step and attempt, the computer
and the window. `liveProposal` is asked at offer, claim, dispatch, grant and
consumption, and once more after it: the asking step is still that attempt of a running
run, its owner still allows this app, window and computer (a scope taken back or narrowed
ends what waits), the
proposal's 15 minutes are not over, the computer is the one named (a claim binds
it when none was enrolled yet), and the window on the host's `target` is the
allowed one. One action waits per computer. An action handed over and never
settled stops further ones in that run until it is settled or abandoned. When the
process that waited went away, the action ends by what the computer settled, and the
step that was started again is told so once (`earlier`) before it can ask anew. The same
holds when the action was closed and the process went away before it saved the agent's step:
each new attempt of that step in that run hears once that something was done or tried. An
action nobody waits for any more is closed after its deadline by the next tick of its
pipeline or by the hourly sweep of the approval cron, whichever comes first.

**Nobody there (`APPROVALS_WAIT`, default off).** When an action, a look or an opening
ends because no computer took it or nobody answered in time, it is over as above and its
place is free. The server then stores an ordinary question (`INPUT`) on the asking run,
to the owner of the computer, and the step stops until it is decided
(`computer-wait.ts`). It waits without an end, holds no computer, no grant and no open
question on the phone, and does not name the app. The answer allows nothing: the step
goes on, looks again where it may look, and proposes anew, so the owner signs what is
there then; a yes to the earlier question stays refused. Only the owner can answer
(`409` for others, `not_yours` when they open it); everyone who may decide can refuse, which
ends the run like the no to every question. When the owner leaves the company or may not
decide any more, the hourly look closes the question with the reason `owner_gone`; a run
that waits for it ends, also when it is paused. A Stop closes the question with the run. A
no of the owner to an action is an answer and opens no question.

**A click takes two answers.** Nobody can approve a point without its picture, so
a click is first a `computer.look` step: `{kind, app, x, y}`, no effect, never
dispatched. Its offer has `op: "look"`. The computer that claimed it takes its
preview and calls
`POST /executor/v1/assignments/:id/click` with
`{relaySessionId, requestId, deviceId, keyId, challengeHash, preview:{computerSessionId, windowId, windowTitle, background?, revision, pngSha256, pointsWidth, pointsHeight, ageMs}}`
(owner access token plus pairing handle). The answer is
`201 {approvalId, expiresAtMs, phone, click:{app,x,y}}`, or `409` for every reason. The server builds the
`computer.click.v1` review from the agent's app and point; the host only says what
its window and picture are, and with `background: true` that it would click without
bringing the app to the front (left out: it brings it there). The window's title and that
flag are in the signed review. The picture goes over `agent/approval-frame.md`: while
`APPROVAL_FRAMES` is off nobody is asked (`409`). A phone app that does not name
`computer.click.v1` in `X-Braavo-Shows` cannot read the review of a click or approve it (`execution-grant.md`). After the phone's yes the server ends the look and writes the
click step, which that same computer must claim and which has its own
execution grant. Both answers must come within the 60 seconds of the one preview.

**Done and only sent.** The signed settlement says `succeeded` when the computer carried the effect out. That
proves the input, not what the app made of it: only a click, a scroll and keys in the background are settled so
after the app showed the change (`reads_back` in the desktop). A text, and everything in front, is settled when it was
sent. The contract has no third outcome; the server tells the two apart itself (`onlySent`, `execution-gate.ts`)
from the action of its step and the `background` the phone signed. The agent hears `done` for the first and `sent` for
the second, the step and the audit say the same, and what cannot be read counts as `sent`. A remote command reports
its own result and is not concerned.

## The agent's own look (`COMPUTER_LOOK`)

Default off; needs `COMPUTER_ACTIONS` and the owner's tick `look` on the step's scope. The reasons are in
`docs/computer-look.md`; this is what a computer has to know.

- Ask with `GET /executor/v1/offers?looks=1`. Without it no look is listed, so an older client never meets
  one. `about.effect.op` is `picture` or `open`; `about.look` is `{runId, attempt, number, provider, window}`.
- Claim and report as for every step. There is no effect, no grant and nothing to settle.
- Answer once with `POST /executor/v1/assignments/:id/seen`: `{computerId, keyId, connectionId, outcome, width,
  height, pointsWidth, pointsHeight, hidden, pngSha256, pngBase64?, issuedAtMs, signature}`. The signature is
  over op `seen`: assignment id, outcome, the five numbers, the hash and the time; the hash binds the bytes.
- `outcome` is `picture`, `opened` (only for `open`), `declined`, `not_shown` or `no_picture` (only for
  `picture`). Only `picture` has sizes, a hash and bytes; every other one sends 0 and "". PNG, at most 1024
  on a side, 512 KiB.
- `201` ends the step. `409` is every refusal, without a reason; `404` while the switch is off.
- `declined` ends looking for the attempt of the asking step. The computer asks its owner itself; the
  platform believes the answer of the enrolled key.

## Worker integration

A pipeline step whose definition has `config.executionHost: "computer"` never
runs on the server (no model call). `executeStep` creates the attempt as
usual, then `runStepOnComputer` (`executor-worker.ts`):

1. waits up to `EXECUTOR_CLAIM_WAIT_MS` (default 120 s) for an acknowledged
   live assignment of exactly this attempt, dispatching through
   `dispatchEffect` as soon as there is one;
2. waits up to `EXECUTOR_SETTLE_WAIT_MS` (default 10 min) for the signed
   settlement, polling every `EXECUTOR_POLL_MS` (default 1 s);
3. `succeeded`: the step is COMPLETED with output
   `{executor:{effectId, effectHash, resultHash, computer}}` (the last 12
   characters of the computer id), no model cost, and with `reaction: "not-checked"` when it was only
   sent (below); `failed`, `unclaimed`,
   `blocked`, `not_running`, `unknown`, `invalid` (old supervised input) or contract off: the step is FAILED with a plain
   reason; run paused or cancelled while waiting: the step goes back to
   PENDING (INTERRUPTED, audit `executor.step_interrupted`); attempt replaced:
   the claim is lost and nothing is written. Transient database errors while
   waiting are retried until the deadline. Waits are capped at 4 min (claim),
   10 min (settle) and 10 s (poll) so the run heartbeat never goes stale.

Whether a step runs on a computer is decided by the passed definition OR the
stored pipeline definition at that position (runner order, same name), so a
caller that drops `config` (for example a rerun) can never run it on the
server. Offers use the same order and name match.

**One effect per step.** A retry, resume or recovery opens a new `run_steps`
row, and a pipeline edit can move a step, so the rule does not key on the row
or the position:

- the rule keys on run and step name; computer steps must have unique names
  in their pipeline (otherwise the step fails at once and is never offered);
- while an effect of that step is unknown, it is not offered or dispatched
  again (the worker reports `blocked`); other steps, including parallel ones,
  are not held up;
- once an effect of that step succeeded (also a
  late success after the step gave up, or after a pause), every later attempt
  adopts that settled success (COMPLETED, "not run again") and dispatches
  nothing;
- failed and owner-abandoned effects do not block.

A run that is not RUNNING when the attempt begins (for example a rerun of a
finished run) fails at once with "Retry the run instead".

## Owner abandon

`abandonEffect(actor, effectId, {effectHash})`: the effect's own owner with
the enrollment eligibility, naming the exact effect hash, only once the
computer can no longer report it live (assignment ended or credential
revoked). Recorded once in place of a settlement (outcome column `failed`
with the reserved result hash, audit `executor.abandon`); a late settlement
then loses. Readback says `abandoned`. The original effect may still have
happened: abandoning accepts that, and the step may be dispatched again.

## Server functions

| Function | Once-only by |
|---|---|
| `enrollExecutor(actor, body)` | `computer_id` PK, `public_key` unique |
| `revokeExecutor(actor, computerId)` | `revoked_at IS NULL` |
| `claimAssignment(actor, attempt, body)` | `UNIQUE(step_id, attempt)` |
| `reportAssignment(actor, body)` | sequence CAS |
| `dispatchEffect(actor, assignmentId)` (server only) | `execution_effects.assignment_id` unique, none while the step has an unsettled effect |
| `settleEffect(actor, body)` | `settled_at IS NULL` CAS |
| `abandonEffect(actor, effectId, body)` | `settled_at IS NULL` CAS |
| `readSettlement`, `readOpenEffects` (EK2-04), `readDispatch`, `readAssignedWork`, `verifyFetch` (MOB-04 c) | read only, never signs |
| `signDispatch(actor, work, grant)` (execution gate only) | nothing stored; each reply is signed anew under the same consumed grant |

The exact effect hash is
`sha256(JSON[ "braavo.execution-effect", 1, tenant, user, run, step, attempt, session, revision, stepIndex, name, sha256(canonical(input)) ])`
from the server step snapshot at dispatch. Opaque to consumers: compare it,
never recompute it. Enroll, claim, report, dispatch and settle share-lock the
active credential row in the same repeatable-read tenant transaction; revoke
runs at read committed and writes it; abandon and the reads take no
credential lock.

## What this is not

No spend, approval, review, Stop or paired decision authority. Location and
settlement are facts about one attempt only. Consumers (MOB-02 execution
grant, MOB-05, OTO-06, EK2-04, BIL-02) bind their own grant to `effectId` and
`effectHash` and consume it once.

## Open

- The clients live in their own repos: desktop (BIL-02) and CLI
  (`docs/executor-client.md`, EK2-04).
- Two asks for one assignment with different request ids at the same moment can
  send two grants to the phone. At most one can be consumed for the effect, so
  the cost is a second prompt, never a second run.
- The click approval is matched, not stamped consumed: `consume_computer_click`
  requires the click to name the executing assignment, which does not exist
  yet when the step input is written. The lock in the consuming transaction closes the reuse.
- The MOB-02 executor-bound grant, its consumption and its
  production caller are built (MOB-02 b, MOB-04 b, c; `EXECUTION_GRANTS` OFF).
- `fetch` is once-only: the first use of a valid statement is recorded in
  Redis for all API hosts (`fetch-once.ts`), whatever it answered. A copy from
  a log or a proxy reads nothing. Sign a new statement for every poll, never
  send one twice. Without Redis nothing is released (`204`).
- Approval anchor runs (`pex_`) whose grant is never consumed are closed
  within 5 minutes after their 5 min deadline (`anchor-sweep.ts`), at once by
  the owner's next ask or the pipeline's next tick. Run lists and run counts
  leave them out; the question itself is in the approvals.
- Platform dispatch key custody and the pinned public key in release builds
  (operator / founder step; no key exists).
- Enrollment authority is the owner session plus key possession; an
  independent provisioning issuer or fresh step-up is still missing.
- Revocation scan: with a custom plan Postgres serves it from the partial
  live index `execution_assignments_live_run`; a generic prepared plan scans
  the table. A partial index `(tenant_id, computer_id) WHERE NOT ended` is
  requested from the schema writer (side notes, MOB-04-schema-request.md).
- `public_key` is still globally unique: a key holder can learn that the same
  key is enrolled elsewhere (needs the private key).
- Deleting the user, run or step cascades credentials, assignments and
  effects: the evidence goes, and with it the position block.
- Renaming a step lifts its block (the rule keys on run and name).
- Two attempts of the same step live at the same instant are not
  serialized against each other (the runner opens a new row only after the
  previous one stopped running).
- The work snapshot is the step row's current input; it is the dispatched
  input because a step's input only changes together with a new attempt,
  which ends the assignment. The dispatch proof's `stepDigest` is computed at
  read time, not stored at dispatch.
- Tool-level effects inside a step are not individually dispatched.
- No device, live or usability evidence.
