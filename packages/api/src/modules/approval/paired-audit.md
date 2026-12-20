# G04 decision receipts for EKP-04 and GOZ-09

## Read boundary

Keep OFF. Apply 20261219123500_paired_audit_receipts after #700, then
paired-delivery-grants.sql as owner before activation. No new runtime schema
access. Production needs the trusted computer-step producer and enrolled
mobile signing submission. Exact actions, paired outbox configuration and
paired phone decisions are prerequisites. Do not turn these on for exports.

POST /api/v1/approvals/paired/receipt with application/json and only
`{"approvalId":"<server approval ID>"}` in the body keeps the ID out of access
log URLs. No query parameters. The read uses authenticated middleware
and pairedAudit(req) on the server. It returns one strict receiptV1 object,
private, no-store. Only the original actor with current verified ADMIN/OWNER
access and membership in the original active company can read. The executor
binds tenant context in a new transaction. Never pass client identity overrides,
a deciding transaction or a general app connection. A different admin cannot
read it. Missing credentials fail authentication. Unavailable, unauthorized
after authentication, disabled or invalid receipts give 404 {"error":"Not found"}.
No list, reverse lookup, tenant-wide auditor permission or pagination exists.

Only a committed paired_audit.decisions row with its atomic immutable projection
can produce a receipt. No backfill, preflight, outbox, ordinary approval,
unsigned cancellation, rollback or inference from HTTP success. Retirement
does not erase evidence. A receipt grants no authority to decide or resume.

## Allowed data

Use the existing strict parser in device-pairing/decision-receipt.ts for each
server result. Reject the entire object on unknown fields (including nested),
wrong version, invalid refs or missing fields. Never copy raw records, URLs,
identities, keys, nonces, signatures, action hashes, user text or errors.
Example of the complete allowed shape (synthetic only)

```json
{
  "protocol": "braavo.decision-audit",
  "version": 1,
  "receiptRef": "c33d2025bbeca226b7f3068083a80811",
  "actorRef": "b3ea6eb80bf0aea36aa9e2ae06a8f4c0",
  "deviceRef": "be096b57fc631ea82118d5462f0613ea",
  "sessionRef": "7a5bb3267f5e06a7ef154c8796286b5a",
  "phoneSessionRef": "90b58135c47649aecccf9b2ac93c8b35",
  "decidedAtMs": 1800000001000,
  "decision": "APPROVED",
  "scope": {
    "tenantRef": "ca065a8303b4bb785b10acfb91306483",
    "runRef": "a0c0ed64aa0036b8b144f834ad037be3",
    "approvalRef": "daa467994bd4c1f418327bc2a7286057",
    "actionRef": "b580f56f1336dd73d61a4d83c2efeaf8"
  }
}
```

The sibling rejected vector in device-pairing/__tests__/audit-receipt-v1.json
illustrates REJECTED. An extra scope.actionHash or a top-level email invalidates
either example. Database claim time is UTC epoch milliseconds. Receipt UUIDs
lose hyphens. Other refs are persistent random UUIDs per tenant and subject
kind. Device includes the key binding. Session is the origin, phoneSessionRef
the separate phone. Action includes run, relay, task, local action and revision.
Treat all refs and time as linkable pseudonymous data within the tenant.

## Downstream ownership

- EKP-04 can use the single authorized projection for download redaction.
  Recheck authorization at download. Omit unnecessary refs, never join to raw
  data or fall back to unfiltered logs. Separate formats need their own schema.
- GOZ-09 can verify a separately versioned export over the exact redacted
  content. Define canonical encoding, integrity proof, completeness and replay
  checks separately. This receipt is neither device-signed nor proof of an
  exhaustive export. Fail closed on missing evidence for a requested event.
- Broader access or bulk reads require a separately reviewed authorization
  policy and backend interface. Neither consumer should query private tables.

## BRA-408 daily chain → GOZ-09

After 20261219180600_paired_daily_chain reapply paired-delivery-grants.sql
before use. Keep OFF. Only new paired receipt inserts participate. ES256 v1
verification and the receipt format stay unchanged. No historical backfill.
Each stream covers one actor in one tenant and company. The random stream
alias and all references remain private. No general app reads or list grant.

For each known approval use public.read_paired_link(tenant,target,actor)
in a fresh restricted pairing transaction with authenticated actor, current
tenant context and the same gates as readPairedAudit. It returns null on
missing evidence or access loss. Never accept actor, tenant or head from an
upload. Parse each result with pairedLink. Pass ordered results and a fresh
independent server lookup's head to verifyPairedChain. Reject false, missing
positions, mismatched snapshots or unavailable reads. Retry from a fresh
snapshot on concurrent append. Never sort, deduplicate or infer a missing
event. This requires all known IDs from genesis. No enumeration, new HTTP
endpoint or CSV change here. A database owner remains trusted. Hashes alone
cannot prove authenticity against a substituted head.

braavo.daily.v1 uses SHA-256 of the UTF-8 pipe-joined fields in paired-chain.ts.
Position starts at one. recordedMs is database append time after serialization,
distinct from decidedAtMs. Day is floor(recordedMs / 86400000) in UTC.
The last digest per occupied day commits to its count, all prior links and
the previous occupied day's final digest. Genesis uses 64 zeroes. Empty days
produce no events. The current day is provisional. No job mutates a checkpoint.

## Stop authority (BRA-408, contract only, OFF)

device-pairing/stop-authority.ts defines the only accepted Stop source: an
ES256 `braavo.signed-stop` v1 envelope from the enrolled phone key, signing the
exact array [protocol, 1, "ES256", tenant, user, device, key, origin session,
run, relay session, nonce, expiresAtMs]. The server derives every expected
field from authenticated state, never the envelope. A signed approval or
rejection (`braavo.signed-approval`) never verifies as Stop and a Stop never
verifies as a decision (tests cover both). A signed decision stays bound to the
authenticated origin session and separate phone session by deviceProof and
decisionReceipt, unchanged.

stopReceipt() returns a strict `braavo.stop-audit` receipt (decision STOPPED)
only after StopAuthority.claimOnce commits one row. The relay Stop is published
by the caller only after a receipt exists; a missing receipt is neither
permission to retry nor to skip the record. Legacy relay kill is unchanged and
emergency Stop must never be blocked on this reader or on the chain.

The Stop receipt has exactly the decision-receipt field set so braavo.daily.v1
hashes it unchanged: scope.approvalRef is the alias of the Stop event
(kind 'stop') and scope.actionRef the alias of (run, relay session).
verifyPairedChain accepts either receipt kind in one stream, in order, and
rejects any relabelling between them.

Missing for CODE T (needs the shared schema owner): a paired_audit stop table
that is immutable, unique per (tenant, relay session) and per nonce; a
projection into paired_audit.receipts with the shape above (the link trigger
already chains it); a SECURITY DEFINER claim function that locks the run,
relay session, both live pairing sessions, membership and active key, and
rejects an ended run or already stopped relay; grants for the pairing role; and
the executor adapter implementing StopAuthority.claimOnce. No relay route,
endpoint, backfill or CSV change here. Host-side confirmation that the stop
took effect is a separate device and live proof (H/L).
