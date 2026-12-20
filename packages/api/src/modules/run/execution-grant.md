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
   everything back, then writes `approval.requested` to `activity_log`.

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

## Consuming (not here)

`executionGrantAuthorizes(review, expected)` is the pure check a consumer runs
before handing the effect to the computer: exact tool, tenant, approval run,
action hash and the still-unknown effect from readback. It is never
permission on its own.

Once-only consumption must be one database transition, like
`consume_computer_click`: only the pairing role's definer may stamp
`approvals.consumed_at` on a `p16_` grant, and the pairing role cannot read
executor tables. The function is requested from the shared schema writer
(side-notes `MOB-02-schema-request.md`): `consume_execution_grant(tenant,
actor, approval, review, computer, connection)` locks the grant, the signed
decision, the live delegated phone, both sessions, the assignment (live,
acknowledged, same computer and connection), the effect (`settled_at IS NULL`,
same hash) and the executing step, then stamps `consumed_at` once.

## Open

- `consume_execution_grant` and its grant to `aicos_pairing` (shared schema).
- The executor route and worker (MOB-04 b #754) must call the consume and
  withhold the effect from the computer until it returns a deadline.
- The two-phone refusal is enforced in code but not exercised by a test.
- The review omits the assignment's connection id; the consume checks it.
- Desktop and CLI clients, phone UI copy for this tool, device and live
  evidence (H, L, U).
