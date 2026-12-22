# Executor contract v1 (BRA-428 G21, MOB-04)

OFF. Requires `RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS` and `EXECUTOR_CONTRACT`
all `true` (and `WORK_SESSIONS` for any attempt to be current). Synthetic tests
only; no device, live or usability evidence. This file is the contract the
desktop and CLI daemon clients and BIL-02's signed-spend verifier build on.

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

Every executor statement is ES256 (IEEE P1363 r||s, base64url, no padding) over
the exact JSON array built by `statement.*` in `executor-contract.ts`:
`["braavo.executor", 1, "ES256", <op>, tenantId, userId, ...]`. No whitespace,
lowercase UUIDs (uppercase is rejected, not normalised), `issuedAtMs` at most
30 s old and 5 s ahead. Replay is also closed in the database (enroll by
computer, claim by attempt, report by sequence, settle by effect). `fetch`
(MOB-04 c) is a read and is fresh only, not once-only.

| op | Signed fields after tenant, user |
|---|---|
| `enroll` | computerId, keyId, publicKey, issuedAtMs |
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
| `POST /enroll` | `{computerId, keyId, publicKey, issuedAtMs, signature}` | `201 {computerId, keyId}` |
| `DELETE /computers/:computerId` | none | `200 {status:"revoked"}`, `503` + `Retry-After: 1` on `conflict` (call again), else 409 |
| `GET /offers[?runId=]` | none | `200 {offers:[{runId, stepId, attempt, sessionId, revision}]}`: the owner's running steps configured for a computer and not yet claimed, every value from server state |
| `POST /claims` | `{runId, stepId, computerId, keyId, connectionId, issuedAtMs, signature}` | `201 {assignmentId}`. The verified binding is the server's current offer for that step; sign exactly the offer you read |
| `POST /reports` | signed `report` body | `200 {ok:true}`. Sequence 1 acknowledges; then heartbeat `running` with sequence+1 about every 5 s. The lease is 15 s; a lapsed lease is never renewed and the attempt cannot be claimed again |
| `GET /assignments/:id/effect?computerId=` (`EXECUTION_GRANTS` off) | none | `204` until the server dispatched; then `200` work (below) while the effect is unknown and the assignment live |
| `GET /assignments/:id/effect?computerId=&keyId=&connectionId=&issuedAtMs=&signature=` (`EXECUTION_GRANTS` on, MOB-04 b, c) | the signed `fetch` statement as query values (`issuedAtMs` a decimal string without leading zeros), exactly these five and no other parameter (anything else answers `204`) | As above, but only with a fresh `fetch` signature by the enrolled key of `computerId` for the `connectionId` the claim signed and this assignment; a bare, forged, stale or other connection's request gets `204` and consumes nothing. The reply stays `204` until the owner's phone-approved execution grant for this effect is consumed once for this computer and connection; the work then carries `grant:{approvalId, startBy, startWithinMs}`. A query without a valid lowercase `computerId` is 409 |
| `POST /assignments/:id/grant` (MOB-04 c) | header `X-Braavo-Pairing-Handle` of the owner pairing session (side `owner`); body exactly `{relaySessionId, surface:"desktop"\|"cli", requestId, deviceId, keyId, challengeHash}` | `201 {approvalId, effectId, phone:{deviceId, keyId}}`: the run.executor.effect.v1 grant for this assignment's dispatched unknown effect was sent to the owner session's one verified phone. The handle is read only over HTTPS, with no query string in the URL and exactly one `Authorization: Bearer` header (`device-pairing/handle.ts`); otherwise the answer is a plain 409. The grant's approval anchor run is never executable (no resume, retry or redelivery). 404 while the executor contract is off and 401 without the access token, as every route; 409 for the execution grant flags off, no pairing executor, a missing or phone-side handle, a phone that does not match, zero or two phones, no dispatched unknown effect, a live grant already sent for this assignment, a used `requestId`, an inactive relay host or any other refusal |
| `POST /settlements` | signed `settle` body | `200` settlement readback |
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
  computer's wall clock. Too late: do nothing and do not settle; the effect
  stays unknown.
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

## Daemon client duties (desktop and CLI)

1. Generate a P-256 key in the OS key store; never export the private half.
   Derive `computerId`; enroll once. Keep `keyId` stable per key.
2. Use a fresh random `connectionId` (lowercase UUID) per process start.
3. Poll `GET /offers`. Claim only an offer the user has started on this
   computer; sign the exact offer values. One computer per attempt, never
   reassigned; a lost race is a 409.
4. Report sequence 1 at once, then heartbeat. Stop heartbeating (or send
   `end`) only after settling.
5. Poll the effect. Execute only the received `step` snapshot, at most once
   per `effectId` (persist the settled ids locally). Do not recompute
   `effectHash`; treat it as an opaque id to sign. With `EXECUTION_GRANTS`
   on, sign a fresh `fetch` statement for every poll; while it answers `204`
   after the dispatch, the owner's host asks once for the phone grant
   (`POST /assignments/:id/grant`, owner pairing handle, a new random
   `requestId` per ask) and keeps polling; then honour `grant.startBy` and
   `grant.startWithinMs` as above.
6. Settle with the signed `settle` statement over the server `effectHash`.
   A timeout or transport error is resolved by reading back, never by
   executing again. A resent settlement is safe (once-only).
7. Never settle with the reserved abandon hash
   `sha256("braavo.execution-effect.abandoned.v1")`; it is refused.

## Dispatch proof (verification key distribution)

When the operator configures a platform dispatch key, every work answer
carries `proof = {alg:"ES256", kid, stepDigest, issuedAtMs, expiresAtMs, signature}`
signed by the platform over
`["braavo.executor-dispatch", 1, "ES256", kid, tenantId, userId, computerId, assignmentId, effectId, effectHash, runId, stepId, attempt, sessionId, stepDigest, issuedAtMs, expiresAtMs]`
with `stepDigest = sha256(canonical({stepIndex, name, input}))` (sorted keys,
no whitespace, `canonical` in `executor-contract.ts`) and
`expiresAtMs = issuedAtMs + 60000`.

- Server key: `EXECUTOR_DISPATCH_KEY` (P-256 PKCS#8, base64url) and
  `EXECUTOR_DISPATCH_KID` (`[A-Za-z0-9_.-]{1,64}`). Absent or invalid: no
  proof is issued and the work answer has no `proof`.
- Distribution: the public key is **pinned in the desktop and CLI release
  build**, keyed by `kid` (raw uncompressed point, hex `04…`, the same encoding
  as `executor_credentials.public_key`). It is never fetched from the API at
  run time (that would trust the channel it is meant to check). Rotation:
  ship the new `kid` in a release, then switch the server; keep the old `kid`
  pinned for one release.
- Executors verify before acting: known pinned `kid`; signature; `tenantId`,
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
  `{"kind":"computer.effect","approvalId","actionHash","app","op","x","y","value"}`
  (`x`, `y`, `value` may be null). The verifier requires `kind`, and requires
  `approvalId`, `actionHash`, `app`, `op`, `x`, `y`, `value` of the
  `EffectInput` to equal the snapshot's exactly. `control_id` stays local
  (the live desktop control session) and is not in the proof.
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
   characters of the computer id), no model cost; `failed`, `unclaimed`,
   `blocked`, `not_running`, `unknown` or contract off: the step is FAILED with a plain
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
| `readSettlement`, `readDispatch`, `readAssignedWork`, `verifyFetch` (MOB-04 c) | read only |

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

- Desktop and CLI daemon clients (not built here); BIL-02 verifier and its
  caller. The MOB-02 executor-bound grant, its consumption and its
  production caller are built (MOB-02 b, MOB-04 b, c; `EXECUTION_GRANTS` OFF).
- `fetch` is fresh only (30 s), not once-only: a replay inside that window by
  a holder of the owner's access token reads the same work for the same
  connection; it cannot report or settle without the key.
- Approval anchor runs (`pex_`) whose grant is never consumed and whose
  owner never asks again stay `WAITING_APPROVAL` after their 5 min deadline
  (they hold that pipeline's scheduled ticks) until a sweeper closes them;
  none exists yet. They also appear in run lists like the `pr16_` review
  anchors.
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
