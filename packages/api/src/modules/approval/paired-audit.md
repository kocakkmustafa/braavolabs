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

## Stop authority (BRA-408, OFF)

device-pairing/stop-authority.ts defines the only accepted Stop source: an
ES256 `braavo.signed-stop` v1 envelope from the enrolled phone key, signing the
exact array [protocol, 1, "ES256", tenant, user, device, key, origin session,
run, relay session, nonce, expiresAtMs]. A signed approval or rejection
(`braavo.signed-approval`) never verifies as Stop and a Stop never verifies as
a decision. A signed decision stays bound to the authenticated origin session
and separate phone session by deviceProof and commit_signed_paired_decision,
unchanged. No signed decision grants Stop, guest access or a second reviewer.

device-pairing/stop-claim.ts (PAIRED_PHONE_STOP, OFF) runs on the
pairing executor. Tenant, user and phone session come from authentication;
origin session, run, relay session, device, key and public key come from a
server-created paired delivery that phone already received. Only nonce and
expiry come from the envelope, and expiry is bounded to 120 s. After the
signature verifies it calls commit_signed_paired_stop, which rechecks under
lock: both live pairing sessions, enrolled unrevoked credential, membership,
active company, verified ADMIN/OWNER, the run owning that relay session through
that delivery and not completed more than 120 s ago. One Stop per run and relay
session, and per tenant nonce; a
replay returns no receipt. The insert projects a strict `braavo.stop-audit`
receipt (decision STOPPED, approvalRef = Stop event alias, actionRef = (run,
relay)) into paired_audit.receipts, and link_receipt chains it in the same
immutable links table and braavo.daily.v1 digest, in its own per (tenant,
actor, company) stream `chain-stop-v1`. Decision streams keep `chain-v1`
unchanged, so read_paired_link and the contiguous decision CSV export are not
affected. Run and relay rows are KEY SHARE locked so a legacy kill never waits. read_paired_stop_link reads it back
under the same authority as read_paired_link; a mismatch throws so the
transaction rolls back.

It records who asked. It never cancels, retires or resumes a run, and the
legacy relay kill neither waits for nor depends on it. Missing: host-side
confirmation that the stop took effect (H/L). The record does not say whether
the host had already ended when the Stop was signed.

device-pairing/stop-router.ts mounts it at `/api/v1/paired-stops/v1`, phone
side only: access token plus the phone pairing handle, JSON POST. Every route is
404 unless PAIRED_PHONE_STOP and PAIRED_APPROVAL_OUTBOX are exactly `true`.
It does not depend on EXACT_ACTION_APPROVAL or PAIRED_PHONE_DECISIONS.

| Route | Body | 200 |
|---|---|---|
| `/review` | `{approvalId}` | `{fields: {tenantId, userId, deviceId, keyId, sessionId, runId, relaySessionId}}` |
| `/record` | `{approvalId, confirmed: true, envelope}` | `{recorded: true, receipt, attempt: {runId, nonce}}` |
| `/receipt` | `{approvalId, nonce}` | the same answer as `/record`, for this phone session's own attempt |

approvalId names the `p16_` delivery this phone session received. `sessionId`
is the origin session; the phone adds a fresh 32 character base64url nonce and
expiresAtMs (at most 120 s ahead by the server clock) and signs the UTF-8 bytes
of the array above as compact `JSON.stringify` output, where version and
expiresAtMs are numbers. The envelope is exactly:

```
{"protocol":"braavo.signed-stop","version":1,"algorithm":"ES256",
 "payload":{tenantId,userId,deviceId,keyId,sessionId,runId,relaySessionId,nonce,expiresAtMs},
 "signature":"<raw 64 byte r||s, unpadded base64url, 86 characters, never DER>"}
```

Any extra key is refused. Every refusal of the claim, a replay included, is one
generic 404. Before it, the shared layers answer as elsewhere: 400 for a pairing
handle without TLS or with a query string, 401 for the login, 429 above 60
requests a minute per user. 503 on `/record` means the audit rolled back or its
outcome is unknown; on `/review` and `/receipt` nothing was written. None of these says
anything about the run.
`recorded` is an audit fact, not proof that the host stopped. The app must send
the ordinary Stop at once and must never wait for this route. It should call
`/review` when it opens the delivery, not at the moment of Stop.

**Host end.** A delivery whose relay host was really seen to end (this user's exact
session with the host's own end marker, or a delivered kill) is retired through
`end_paired_delivery`: every decision is refused from then on, but a signed Stop is
still accepted for 120 s, by the database clock. Every other gone host (no registry
record, an unknown marker, another user or surface) and every other revocation is
final at once. The 120 s after the end of the run apply as well.
The executor refuses to start with PAIRED_APPROVAL_OUTBOX on until
`paired-delivery-grants.sql` has been run again after migration `20261222100200`.

**Lost answer.** `/receipt` gives the phone that lost the answer the same answer
again. It never records. Redis keeps a pointer for 15 minutes under a hash of tenant,
user, phone session, approval and nonce, written before the commit; the receipt and
the right to read it come from `read_paired_stop_link` every time. A 404 there says
nothing about why (refused, rolled back, another session, forgotten) and never means
"not recorded". `attempt` ties the otherwise opaque receipt to the run and nonce.

**Relay session.** While PAIRED_PHONE_STOP is `true`, the paired review
(`/approvals/:id/paired/review`) also carries `relaySessionId`, so that the phone
compares it with `/review` before it signs. With the switch off that answer is
unchanged; older phones refuse the extra key, so they need the update first.

A delivery belongs to its approval run. For an execution grant the phone signs for the
executing run that the reviewed text names, not for the approval run; the database takes it
only while the assignment of the grant belongs to that run (migration
20261224000300_paired_stop_executing_run).

## MOB-12 Watch decisions (BRA-435)

Keep OFF (`WATCH_DECISIONS`). After migration 20261221100300_watch_decisions run, as owner and
in this order: `pairing-role-setup.sql`, `paired-delivery-grants.sql` (EXECUTE on
`consume_watch_grant`), then `watch-decision-grants.sql` (Watch table privileges). The pairing
executor refuses to start if `aicos_pairing` holds more than those privileges, and with the flag
ON it also refuses to start without them. Routes live under `/api/v1/watch-decisions/v1` (phone
side: access token plus pairing handle). Prerequisites as above: exact actions, paired outbox, paired
phone decisions (the routes 404 without them). Grant issue and decide re-check the phone decision's
live prerequisites (company member who may decide, both pairing sessions live, pending approval of
a waiting run).

**Enrolment** (`device-pairing/watch-enrollment.ts`) carries two ES256 signatures made at most two
minutes earlier: the phone's enrolled key over the statement that names both devices, the Watch key
and its validity, and the Watch key's own over the same devices. Access token and handle alone
enrol nothing. A key stored without the phone's signature gets no grant and decides nothing.

**Deciding.** With the definer `commit_watch_decision` (its own migration, then
`watch-decision-grants.sql` again) the Watch decision and the approval change in one transaction and
the receipt says `committed: true`; the flag is read back from the approval, never assumed. On a
database without it only a refusal by the Watch is recorded: `committed: false`, the approval stays
pending. The API asks the database, so code and migration go out in any order.

**What a Watch may decide** (`watchMay`): it may refuse a review. It may allow one only with
`WATCH_APPROVALS` (OFF, its own switch), and never a click, an effect with a readable review, a site
permission or an external control: those need the phone. The consumer of an execution grant accepts a
Watch's yes only while that Watch key is live; the consumer of a click takes the phone's signature only.

**Refusals.** One 404 for all, but `grants` and `decisions` answer 409 to the phone session that had
received the request when it was decided before (`decidedBefore`), so the Watch can say so.

**Audit.** The same receipt fields under the protocol `braavo.watch-decision-audit`, `deviceRef` for
the Watch, in a chain of its own. In a CSV the first column says `braavo_v1_watch` or
`braavo_v2_watch`. Phone receipts, their chain and their CSV rows are unchanged.
