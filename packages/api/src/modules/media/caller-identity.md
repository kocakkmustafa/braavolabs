# Verified caller identity v1 (BRA-452, EK1-06)

Model access (`POST /media/generate`) opens only for a calling app
installation the server can verify. Founder decision 2026-12-20: we build the
identity ourselves, on the enrollment and signing we already have, not a
parallel scheme. Flag `MEDIA_CALLER_IDENTITY` (default off). With the flag off
nothing is bound and generation stays denied, exactly as after #648.

## Installation identity

Every installation already gets a device-bound P-256 key at enrollment, with
proof of possession and permanent revocation:

| App | Credential | Enrollment | Live means |
|---|---|---|---|
| Mobile | `device_credentials` (phone pairing, ES256) | QR pairing, `braavo.device-pairing` | `enrolled_at` set, `revoked_at` null, and both pairing sessions it was enrolled under (owner and phone) unrevoked and unexpired, as for paired approvals |
| Desktop, CLI | `executor_credentials` (MOB-04, ES256) | `braavo.executor` enroll statement | `revoked_at` null, and `EXECUTOR_CONTRACT` on (only then can the owner revoke it) |

For both, the user must still meet the enrollment eligibility (verified
e-mail, role ADMIN or OWNER). Phone checks run in the dedicated pairing
executor (`aicos_pairing`, the only role that can read `pairing_sessions`);
without a configured pairing executor there is no phone identity.

Both store the uncompressed point as lowercase hex. The installation id is
`device:<deviceId>` or `executor:<computerId>`; it becomes the
`applicationId` of the media authority.

## Request proof

Header `x-braavo-caller`:

```
1.<kind>.<credentialId>.<keyId>.<requestId>.<issuedAtMs>.<signature>
```

`kind` is `device` or `executor`; `requestId` a fresh lowercase UUID;
`signature` ES256 (IEEE P1363, base64url, 86 chars) over the exact text

```
["braavo.caller",1,"ES256",<operation>,tenant,user,kind,credentialId,keyId,requestId,issuedAtMs,sha256(canonical(body))]
```

as produced by `callerStatement`. `operation` is `media.generate`
(`mediaGenerateOperation`). Numbers in the body are hashed as the server
re-serializes them (ECMAScript `JSON.stringify`: `1` not `1.0`, `0.01` not
`0.010`); clients must sign that form. Tenant and
user come from the authenticated session (`req.auth`), never from the header.
`canonical` is the sorted-key JSON of `run/executor-contract.ts`, so the
signature binds the exact prompt or text, model, voice and cost
acknowledgement. The domain `braavo.caller` keeps these statements apart from
pairing, executor, review and decision signatures, and the operation keeps one
route's proof from verifying on another.

## Server checks (`requireVerifiedCaller`)

In order, any failure is the same `403 CALLER_IDENTITY_REQUIRED` with no
detail:

1. Session present; header parses strictly (no repair; uppercase UUIDs and
   extra fields refused; executor ids must be UUIDs).
2. Fresh: at most 30 s old, 5 s ahead (`fresh` of the executor contract).
3. A live installation (table above) for exactly this tenant, user,
   credential id and key id (Prisma filters, tenant context set by
   `authMiddleware`). Unknown, pending, revoked, session-ended, demoted,
   another user's or another tenant's installation: refused.
4. Signature verifies with that credential's key.
5. Once only: `SET NX` of a hashed (tenant, user, kind, credential, requestId)
   key in Redis for 10 minutes, far beyond the 35 s freshness window so clock
   skew between instances cannot outlive it. Spent only after a valid
   signature, so a stranger cannot burn ids. Store error or no answer within
   1.5 s (the shared client queues while offline): refused.

An admitted installation is recorded in `activity_log`
(`media.caller.verified`, resource id = installation id, operation and request
id; never input, header or signature). Refusals are not logged. With the flag
on, the identity check runs before body validation, so a request without a
caller header gets 403 even if its body is also invalid.

Then the request is bound once with `bindMediaAuthority`. `allowsModel`
requires the same `applicationId` and checks liveness again inside
`requireMediaAccess`. A revocation committed after that check but before the
provider call (no lock is held across it) does not stop that one request.

## Grants (`caller-grants.ts`)

`allowsModel` also needs a live row of `caller_model_grants` for exactly this
installation, operation, provider, model and voice. No wildcard, no default:
without a row the answer is `403 MEDIA_ACCESS_DENIED`. A phone names its own
device id, so its grant counts only for the one live key that had this id when
it was granted: a key enrolled later, or two live keys with one id, get nothing.

`/media/caller-grants`, 404 while the flag is off; ADMIN or OWNER with a
verified e-mail, read from the database and not from the session:

- `GET /`: `{ grants }`, one's own live ones; for the OWNER the whole workspace's (at most 1000).
- `POST /` `{ applicationId, operation: "media.generate", provider, model, voice? }`:
  201, only for an enrolled, unrevoked installation of one's own (else 404);
  whether its sessions and switches are live is checked at every use;
  `409 CALLER_GRANT_EXISTS`, `409 CALLER_GRANT_LIMIT` (200 live per
  person; at the limit, the grants of revoked installations are revoked first).
  `FAL` takes no voice, `ELEVENLABS` needs one, for `GOOGLE_TTS` model and voice are the same name.
- `DELETE /:id`: 204, final; one's own, for the OWNER anybody's.

Each grant and revocation is in `activity_log`, written in the same transaction.

## Masking boundary (unchanged)

`requireMediaAccess` still refuses input or model or voice text that looks
like a secret, credential, URL, e-mail or long digit run
(`unsafeTemplateText`) for verified callers too. This module never reads,
logs or stores the input; it hashes the body only to verify the signature.
Restricted history and ledger from #648 are unchanged.

## Clients (not in this change)

Each app signs with the key it already holds: mobile with its paired key
(same Secure Enclave / Keystore key as pairing), desktop and CLI with their
executor key. Steps per client: build the canonical body, compute the
statement, sign, send the header with a new `requestId` per attempt. A retry
after a lost reply needs a new `requestId` and signature.

## Open

- No client creates or shows a grant yet.
- Desktop and CLI are told apart by the signed `app` of the enroll statement
  (executor-contract.md); no client sends it yet, so it is empty.
- No client signs yet (mobile, desktop, CLI wiring); no device, live or
  usability evidence.
- Only `/media/generate` is gated. Other model routes (chat, runs) authenticate
  the user, not the installation. The web dashboard has no installation key, so
  gating them would shut the browser out; that needs its own switch.
- A phone credential is not bound to the current phone push session.
- Enrollment authority is inherited: an executor key is enrolled by the owner
  session plus key possession only (executor-contract.md, Open), so a stolen
  ADMIN/OWNER session can enroll its own executor. An independent
  provisioning issuer or step-up is still missing.
- `MEDIA_CALLER_IDENTITY` is read from `process.env` like the other contract
  flags (exact `true`); the compose file passes it.
