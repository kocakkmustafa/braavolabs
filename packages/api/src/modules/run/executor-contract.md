# Executor contract v1 (BRA-428 G21, MOB-04)

Internal, unmounted and OFF. Requires `RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS`
and `EXECUTOR_CONTRACT` all `true`. No route, client, worker or production
caller uses it yet. Synthetic tests only.

## Identity

An executor is a desktop or CLI daemon ("computer") holding a P-256 key.
`executor_credentials` binds `computer_id` (UUID, primary key) and `key_id` to one
tenant and user. Enrollment is proof of possession: the daemon signs the `enroll`
statement and the platform accepts it for the server-authenticated owner only
(`actor` comes from `req.auth`, never the body) with the same eligibility as
device pairing (verified email, tenant role ADMIN or OWNER). Revocation is
permanent, runs at read committed, ends every live assignment of that computer
and makes its unsettled effects unknown. It returns `revoked`, `absent` or
`conflict` (not revoked yet after three serialization retries: call again).

Every later statement is ES256 (IEEE P1363, base64url) over a JSON array starting
`["braavo.executor", 1, "ES256", <op>, tenant, user, ...]`. The domain and operation
separate it from device pairing (`braavo.device-pairing`), paired reviews
(`pipeline.step.review.v1`), decision receipts and from each other.
Signed text is the JSON array exactly as built by `statement.*` (no whitespace,
lowercase UUIDs; uppercase UUIDs are rejected, not normalised). Statements
must be at most 30 s old and at most 5 s ahead; replay is additionally closed by
the database (enroll by computer, claim by attempt, report by sequence, settle by
effect).

## Flow

| Step | Function | Signed fields | Once-only by |
|---|---|---|---|
| Enroll | `enrollExecutor(actor, body)` | computer, key id, public key | `computer_id` PK, `public_key` unique |
| Claim | `claimAssignment(actor, attempt, body)` | computer, key, connection, run, step, attempt, session, revision | `UNIQUE(step_id, attempt)` |
| Acknowledge | `reportAssignment(actor, body)` | computer, key, connection, assignment, sequence, event | sequence CAS |
| Dispatch | `dispatchEffect(actor, assignmentId)` | server only | `execution_effects.assignment_id` unique |
| Settle | `settleEffect(actor, body)` | computer, key, connection, assignment, effect, effect hash, outcome, result hash | `settled_at IS NULL` CAS |
| Readback | `readSettlement(actor, effectId)` | none | read only |
| Recovery | `readDispatch(actor, assignmentId)` | none | read only |

The `attempt` binding passed to a claim comes from server state (the running
step), never from the executor. Every executor operation locks the active
credential row (`FOR SHARE`, no write) in the same repeatable-read tenant
transaction, so a concurrent revocation either fails the operation or waits
and then ends the assignment it created. Lost races and duplicates return
null; report and settle may be resent safely because both are once-only.

The exact effect hash is
`sha256(JSON[ "braavo.execution-effect", 1, tenant, user, run, step, attempt, session, revision, stepIndex, name, sha256(canonical(input)) ])`
from the server step snapshot at dispatch. It is opaque to consumers: compare
it, never recompute it. Dispatch locks the assignment and requires it live,
acknowledged and unexpired by the database clock, a live credential and the
current session revision. It refuses while any earlier attempt of the same
step has an unsettled effect. A second dispatch, a timeout or an ambiguous
transport never dispatches again; a lost reply is recovered with
`readDispatch`.

Settlement must come from the assigned computer, key and connection and signs
the server effect hash. It records `succeeded` or `failed` with a result hash
and ends the assignment. Readback returns `settled` with those fields, or
`unknown` while unsettled. `unknown` is never success, failure or permission to
retry.

## What this is not

No spend, approval, review, Stop or paired decision authority. Location and
settlement are facts about one attempt only. Consumers (MOB-02 execution grant,
MOB-05, OTO-06, EK2-04) must bind their own grant to `effectId` and
`effectHash` and consume it once.

## Open

- Enrollment authority is the owner session plus key possession. An
  independent provisioning issuer or fresh step-up is still missing.
- An effect that stays unknown (for example after its computer is revoked)
  blocks further dispatch for that step. Resolution needs a person or a future
  owner-signed abandon record; none exists.
- `computer_id` and `public_key` are globally unique, so a failed enrollment
  can reveal that a random UUID or key is enrolled in another tenant.
- Deleting the user cascades credentials and, through steps, effects.
- Revocation scans `execution_assignments` by computer without an index.
- No HTTP route, desktop or CLI daemon client, or worker integration.
- Effect content is the step snapshot; tool-level effects inside a step are not
  individually dispatched.
- No device, live or usability evidence.
