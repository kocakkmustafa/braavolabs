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
| Mobile, lasting key | `phone_installations` (ES256) | `braavo.phone-installation`, signed by the paired key and the new one | `revoked_at` null, the paired key that vouched for it unrevoked, and the request comes from the login (`pushSessionId`) it was enrolled in; no pairing session needed |
| Desktop, CLI | `executor_credentials` (MOB-04, ES256) | `braavo.executor` enroll statement | `revoked_at` null, and `EXECUTOR_CONTRACT` on (only then can the owner revoke it) |

For all, the user must still meet the enrollment eligibility (verified
e-mail, role ADMIN or OWNER). Checks of the paired key run in the dedicated pairing
executor (`aicos_pairing`, the only role that can read `pairing_sessions`);
without a configured pairing executor there is no `device` identity and no
enrollment of a lasting key.

All store the uncompressed point as lowercase hex. The installation id is
`device:<deviceId>`, `executor:<computerId>` or `phone:<installationId>`; it becomes the
`applicationId` of the media authority.

## Request proof

Header `x-braavo-caller`:

```
1.<kind>.<credentialId>.<keyId>.<requestId>.<issuedAtMs>.<signature>
```

`kind` is `device`, `executor` or `phone`; `requestId` a fresh lowercase UUID;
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
   extra fields refused; executor and phone ids and a phone's key id must be UUIDs).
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

## The phone's lasting key (`phone-installations.ts`)

The paired key asks for a fingerprint each time and dies with its 5 minute
pairing session. The lasting key signs `braavo.caller` without either, and takes part
in the sealed relay sessions of its login (`docs/relay-sealed-envelope.md`, "Increment 4";
`livePhoneKeys`). It has no other power: approvals, Stop and reviews look in `device_credentials`, computers
in `executor_credentials`.

Routes under `/media/phone-installations`, 404 unless `MEDIA_CALLER_IDENTITY`,
`GENERATION_CALLER_IDENTITY` or `RELAY_SEALED_ENVELOPE` is on; 20 requests a minute per person and operation:

- `POST /` `{installationId, keyId, publicKey, deviceId, deviceKeyId, issuedAtMs, approval, signature}`:
  `201 {installationId, keyId}`. Both signatures are over
  `["braavo.phone-installation",1,"ES256",tenant,user,deviceId,deviceKeyId,installationId,keyId,publicKey,issuedAtMs]`:
  `approval` by the paired key, `signature` by the new one. `installationId` is derived
  from `["braavo.phone-installation",1,"id",tenant,user,publicKey]` as for computers.
  Refused, always as `409 {"error":"refused"}`: a malformed or stale body, a wrong id or signature, a
  paired key that is not live with both pairing sessions at that moment, a login without
  `pushSessionId`, a key used before (so also a repeated request).
- `DELETE /:installationId`: `200 {"status":"revoked"}`, also when it was revoked
  before; one's own, from any login. Unknown or somebody else's: the same 409.

The check of the paired key and the insert are one transaction of the pairing
executor. One live key per login: the table's guard ends the old one in that transaction. It
takes its locks in the order of an account closure, so neither waits for the other forever;
a removal and a change of a grant do the same.
Revoking the paired phone (also by closing the account) revokes its lasting keys
in the same transaction, by a trigger. Each change is in `activity_log`
(`phone_installation.enrolled`, `phone_installation.revoked`). The end of a login
revokes nothing by itself: the app removes its key when it signs out, and a token
of a later login has another `pushSessionId`. A sealed session asks for the login row
itself, because there the computer is often the one that asks.

Order of release: the migrations of schema batch 6, this API, then `packages/db/scripts/phone-installation-grants.sql`.
Before the script an enrollment fails; an older API does not start after it.

## Grants (`caller-grants.ts`)

`allowsModel` also needs a live row of `caller_model_grants` for exactly this
installation, operation, provider, model and voice. No wildcard, no default:
without a row the answer is `403 MEDIA_ACCESS_DENIED`. A phone names its own
device id, so its grant counts only for the one live key that had this id when
it was granted: a key enrolled later, or two live keys with one id, get nothing.
The id of a lasting key follows from the key and needs no such rule.

`/media/caller-grants`, 404 while the flag is off; ADMIN or OWNER with a
verified e-mail, read from the database and not from the session (else 403). While only
`GENERATION_CALLER_IDENTITY` is on, both lists answer (the apps read them together, and a lost
phone is removed by its id) and a grant can be taken back; `POST` is `409 CALLER_GRANTS_OFF`, not 404,
which the apps read as "gone". With only `RELAY_SEALED_ENVELOPE` the list of installations answers.

`POST` and `DELETE` need the request proof of any one of the person's own live installations
(`operation` = `POST /media/caller-grants` or `DELETE /media/caller-grants/<id>`), else
`403 CALLER_IDENTITY_REQUIRED`, before the body is looked at. A browser is no exception: the
website changes no grants. The proof is in `activity_log` as `caller.verified`. A person without
any app that can sign ends the grants of an installation by removing it, which needs no proof.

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

## Other routes (`generation-caller.ts`)

Switch `GENERATION_CALLER_IDENTITY` (off). `generationRoutes` lists every route
that makes a model answer, starts, continues or steers a run, creates something
that starts runs by itself, or places a call. The gate stands before all
routers and matches as they do. For these routes `operation` is
`<METHOD> <path below /api/v1 as sent, with its query>`, for example
`POST /pipelines/abc/run`, so a proof for one run opens no other. A request
without a body signs the hash of `null`.

- A person who cannot enroll an app at all (neither owner nor admin, read from
  the database) passes, and a header is not looked at: an app enrolled before
  the person lost the role may still send one.
- With a header: it must be valid, also from a browser. Otherwise the same 403.
- Without a header it passes only from one of our own web addresses
  (`Origin`): the browser holds no installation key. Everything else: 403.
- Limit: `Origin` is set by the browser, but another program can write it too.
  Somebody with a stolen session can therefore imitate the website. The gate
  makes our apps provable; it is no second lock on the session itself.
- The proof says which app asks. Which model answers follows from the agent and
  the workspace, so there is no grant per model here. Removing the installation
  shuts the app out at once.
- An owner or admin whose address is not verified cannot enroll an app yet and
  gets 403 `EMAIL_VERIFICATION_REQUIRED` instead.
- While the switch is on, a path with a doubled slash answers 404: the routers
  would read it as another route than the gate does.
- A proof covers a JSON body only. Any other content type beside it gets 403.
- Not in this list: changes of a grant. They always need a proof, also from a browser ("Grants").
- Not listed: decisions on approvals (saying no must never depend on a proof),
  `/telegram/v1/confirm` (asks for the live session of the paired phone), commands to a
  session on a computer (`/relay`, they also carry the stop), the
  executor routes (signed themselves), memory search and writes (embeddings,
  no generated text), starts without a person (webhook, schedule).
- Admitted requests are in `activity_log` as `caller.verified` with the route
  and the request id, never the input.

Turn it on only after the apps that sign are in use: an older app of an owner or
admin gets 403.

## Clients

Each app signs with a key it already holds: desktop and CLI with their executor
key, a phone with its lasting key (its paired key also works, with a fingerprint each time). Steps per client: build the canonical body, compute the
statement, sign, send the header with a new `requestId` per attempt. A retry
after a lost reply needs a new `requestId` and signature.

## Open

- `GET /media/caller-grants/installations` lists what a grant can be given to: `{ installations: [{ applicationId, app, name, enrolledAt }] }`, one's own live ones. A phone with a live paired key and a lasting key appears twice, as `device:` and `phone:`.
- Desktop and CLI are told apart by the signed `app` of the enroll statement
  (executor-contract.md); empty for computers enrolled before.
- No device, live or usability evidence.
- A paired phone key (`device`) is not bound to the current phone push session; the lasting key is.
- While `ENROLLMENT_CODE` is off, an executor key is enrolled by the owner
  session plus key possession only, so a stolen ADMIN/OWNER session can enroll
  its own executor (executor-contract.md, "Enrollment code").
- `MEDIA_CALLER_IDENTITY` is read from `process.env` like the other contract
  flags (exact `true`); the compose file passes it.
