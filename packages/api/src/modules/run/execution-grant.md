# Execution grant v1 (BRA-235 G16 × G21, MOB-02)

Internal, unmounted and OFF. Requires the executor contract flags
(`RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS`, `EXECUTOR_CONTRACT`), the paired
outbox flags and `EXECUTION_GRANTS`, each literally `true`. Synthetic tests only.

## What it is

A phone decision that may let exactly one dispatched executor effect
(`executor-contract.md`) run. It is the tool `run.executor.effect.v1`,
separate from every review:

| Tool | Meaning | May execute? |
|---|---|---|
| `pipeline.step.review.v1` | paired step review (#705, #716) | never |
| `computer.click.v1` | one supervised click (BIL-02) | only the click |
| `run.executor.effect.v1` | this grant | only the bound effect, once |

A review grant has different bytes and hash, so it can never verify as an
execution grant, and the reverse.

## Sender and target record

`requestExecutionGrant(transaction, request)`:

1. Reads the effect from the server (`readSettlement`, application role). It
   must be `unknown` (dispatched, unsettled) and belong to the owner.
2. In one pairing transaction resolves **exactly one** verified phone: a live,
   delegated credential enrolled for the authenticated owner pairing session
   and equal to the owner's expected device, key and challenge. Zero or two
   candidates refuse. No account-wide fallback.
3. Issues the paired grant (`issuePairedGrant`) on a server-created
   `WAITING_APPROVAL` approval run, never the executing run and never `pr16_`.
   The review binds `effectId`, `effectHash`, `assignmentId` (also the local
   task id), `computerId`, executing `runId`, `stepId`, attempt and work
   session. No amount.
   The approval run must share company and pipeline with the executing run,
   and no other live (unrevoked, not rejected) grant may exist for the same
   assignment.
4. Claims and enqueues it to that one phone under the same locks, or rolls
   everything back, then writes `approval.requested` to `activity_log`. The
   grant is committed before that entry: if the entry fails it is tried once
   more and then reported as an error in the service log, and the answer still
   says that the grant was sent (BIL-02). It used to say "refused" and close
   the approval run of a grant the phone already had.

The effect check in step 1 is a read before the pairing transaction, not
atomic with it: a grant may be sent for an effect that settles a moment
later. The consume re-checks; the grant's lifetime is bounded only by the
paired TTL, sessions and approval run deadline, not by the assignment.

Sender record: `paired_approvals` (recipient user, owner pairing session,
live desktop or CLI relay session, surface). Target record: `paired_outbox`
(that phone's device and key) plus the phone session and public key. The
returned `ExecutionGrantRecord` repeats both.

The phone reads and signs it with the existing paired decision path
(`readPairedReview`, `commitPairedDecision`). An approved decision consumes,
dispatches and settles nothing.

## Consuming (MOB-02 b)

`executionGrantAuthorizes(review, expected)` is the pure check: exact tool,
tenant, approval run, action hash and the still-unknown effect from readback.
It is never permission on its own.

`consumeExecutionGrant(transaction, { owner, approvalId, effectId,
computerId, connectionId })` is the only consumer, behind the same flags
(OFF). It reads the effect back as the application role, refuses another
computer or a settled effect, then in a dedicated committing pairing
transaction rebuilds the canonical review from the sender record
(`paired_approvals`: approval run, relay session, local action, action hash)
and the readback, and calls `consume_execution_grant` (migration
`20261221000700`, EXECUTE only to `aicos_pairing`). The definer checks the
signed decision (joined, not locked) and locks the grant, the live delegated
phone, both sessions, the assignment (live, acknowledged, same computer and
connection, same work session revision), the unsettled effect and the
executing step, and stamps
`approvals.consumed_at` once. `execution_grant_consumptions` is keyed by the
effect, so a replay or a second grant for the same effect gets null. The
caller receives the horizon (least of the grant, session, assignment and run
deadlines) or null; null means the effect is not handed to the computer.

Binding decision: the review binds the computer, not the connection or the
assignment revision. The connection is the authenticated executor channel's
and the definer checks it against the live assignment; the revision is
checked as `work_sessions.revision = assignment.revision` under lock. A new
connection or revision therefore refuses the consume without a new grant
format.

## Open

- Done in MOB-04 b (`execution-gate.ts`): `GET /assignments/:id/effect`
  calls `consumeExecutionGrant` and withholds the work until it returns a
  horizon (`grant.startBy`); settlement and the worker's outcome require a
  consumed grant bound to the same effect. Tested on PG18 as owner and
  `aicos_app` with two phones' grants for one effect read at once (one
  consumption). Issue-time "one live grant per assignment" is a read, so two
  phones asking at once can both get a grant; the effect-keyed consumption
  keeps execution single.
- Done in MOB-04 c / MOB-02 c (`execution-grant-request.ts`): the production
  caller. `POST /executor/v1/assignments/:id/grant` (owner access token plus
  owner pairing handle; body `{relaySessionId, surface, requestId, deviceId,
  keyId, challengeHash}`) reads the dispatched unknown effect of that
  assignment from the server, creates the approval anchor run (`pex_<uuid>`,
  `WAITING_APPROVAL` / `NEEDS_APPROVAL`, deadline 5 min on the database
  clock, the executing run's company and pipeline, once per `requestId`:
  a reused one is 409) and calls `requestExecutionGrant` for the owner session's one
  verified phone (sender `paired_approvals`, target `paired_outbox`). A
  refused request closes its anchor (`CANCELLED`); the gate closes it after
  the consumption or when the grant is rejected or revoked. The effect read
  now needs the executor's signed `fetch` proof (no bare connection id), the
  horizon is compared with the database clock (`grant.startWithinMs`), and
  the run-worker process has the pairing executor. Tested on PG18 as owner
  and `aicos_app` with `aicos_pairing`, including two verified phones on one
  owner session refused (route and direct) and forged fetches refused.
- Done in BIL-02 (`effect-input.ts`): for a supervised click neither the
  request nor the consumption happens unless the click is the one the phone
  approved, picture included; the signed dispatch names the consumed grant
  (`executor-contract.md`, "Dispatch proof", version 2).
- Desktop and CLI clients, phone UI copy for this tool, device and live
  evidence (H, L, U).
