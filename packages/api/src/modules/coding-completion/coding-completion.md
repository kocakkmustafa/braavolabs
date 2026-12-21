# Coding completion receipt v1 (BRA-424, KOD-09 platform)

Internal and OFF. Mounted at `/api/v1/coding-completions/v1`, 404 unless the
executor contract flags (`RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS`,
`EXECUTOR_CONTRACT`) and `CODING_COMPLETION_RECEIPTS` are each literally
`true`. The store is `prisma-store.ts` over schema batch 2 (migration
`20261221100000_coding_completion_receipts`: table
`coding_completion_attestations`, definers `attest_coding_completion` and
`consume_coding_completion`; the runtime role reads the table under the
tenant policy and writes it only through the definers, guarded by
`guard_coding_completion`). Tests may configure another store. Synthetic
tests only.

Before the flag is turned on anywhere, `packages/db/scripts/app-role-setup.sql`
must have run after the migration (it grants EXECUTE on both definers to
`aicos_app`); without it every call is a 500, not a refusal.

## What it serves

The server side of the CLI seam `CompletionAuthority`
(cli `src/daemon/code-completion.ts`, CLI #151):

| CLI call | Route | Answer the CLI accepts |
|---|---|---|
| `lookup(key)` | `POST /lookup` (signed) | `{kind:"coding.completed.v1", key, receipt}` (200) or 204 |
| `consumeOnce(key, receipt)` | `POST /deliveries` (signed) | `{kind:"coding.delivered.v1", key, receipt}` (200) or 409 |
| (terminal step) | `POST /attestations` (signed) | 201 `{outcome, receipt}` or 409 |

`key` is the CLI's `completionKey`: `JSON.stringify(["coding-completion.v1",
account, device, run, attempt])`, every part `[A-Za-z0-9_-]{1,128}`; only
that exact spelling parses. `account` is the token's user id, `device` is the
enrolled executor computer id (`executor_credentials.computer_id`), `run` and
`attempt` are the CLI's local coding session ids. Answers are fresh plain
objects with exactly three own data properties, as the CLI reader requires.

## Terminal attestation

`POST /attestations {key, outcome, workHash, computerId, keyId, issuedAtMs,
signature}`. The signature is ES256 by the live enrolled computer key over
`["braavo.coding-completion",1,"ES256","attest",tenant,user,computerId,keyId,key,outcome,workHash,issuedAtMs]`
(tenant and user from the token, domain separated from executor, pairing and
review statements; fresh within 30 s / 5 s). The key must name the token's
account and the signing computer.

One terminal attestation per tenant/account/run/attempt. The server makes the
receipt (24 random bytes, base64url); the store sets attested_at and an expiry
(24 h) from one database clock reading. The receipt is returned by attest only
while it is still deliverable. Repeating the same
statement is idempotent (same receipt). Any other terminal statement for that
attempt (another outcome, work hash, computer or key) is refused, so a failed
or abandoned attempt never becomes a completion and a second device never
takes an attempt another device holds. Only `completed` yields a receipt.

`workHash` is opaque (sha256 of the CLI's durable local closure). The server
does not and cannot verify the coding work itself: the attestation is the
enrolled computer's signed terminal statement, recorded once by the server.

## Lookup and once-only delivery

Lookup is signed (`[...,"lookup",tenant,user,computerId,keyId,key,issuedAtMs]`)
and returns the receipt only to the attesting computer itself, for the
actor's own account, while the computer key is live, the
attempt is `completed`, undelivered and unexpired. Everything else is 204.

`POST /deliveries {key, receipt, computerId, keyId, issuedAtMs, signature}`,
signed over `[...,"deliver",tenant,user,computerId,keyId,key,receipt,issuedAtMs]`.
The authorized sender is the live enrolled computer that attested. The store
stamps `delivered_at`/`delivered_by` once per tenant/account/run/attempt
(across every device) in one transaction that rechecks identity (account,
attesting computer and key, key unrevoked), receipt and expiry under row
locks, and writes the delivery acknowledgement and `activity_log`. A replay,
a second client, a replacement device, a retry after a lost reply or an
expired receipt gets 409 and never a second ack. The CLI never retries an
ambiguous reply.

## Code

- `contract.ts`: kinds, key, schemas, signing statements.
- `service.ts`: `attestCompletion`, `lookupCompletion`, `deliverCompletion`
  over the injected `CodingCompletionStore`; `configureCodingCompletionStore`.
- `router.ts`: transport; generic 409, `Cache-Control: private, no-store`;
  default store is the configured one, else the database store.
- `prisma-store.ts`: the database store; each method one tenant-bound
  transaction, refusals are null.
- `__tests__/prisma-store.db.test.ts`: real Postgres as the owner and the
  restricted `aicos_app` role.
- `__tests__/memory-store.ts`: test-only reference store.

## Open

- CLI: bind `CompletionAuthority` to these routes (sign with the executor
  key, attest after durable local closure), flag OFF.
- The server attests the enrolled computer's signed statement, not the work.
