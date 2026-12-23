# Approval frame transport (BIL-05 platform, `approval-frame.v1`)

One redacted screenshot for one paired computer-click grant (`p16_…`, tool
`computer.click.v1`, BIL-02 #720). Flag `APPROVAL_FRAMES` (default OFF), and it
also needs `PAIRED_PHONE_DECISIONS`, `PAIRED_APPROVAL_OUTBOX`,
`EXACT_ACTION_APPROVAL`, `RUN_EXECUTION_HOST`, `COMPUTER_ASSIGNMENTS` and a
configured paired approval source. Otherwise every route answers
`404 {"error":"Not found"}` before authentication.

Base: `/api/v1/approval-frames/v1`. All routes: bearer auth, `approval:decide`,
the native pairing handle header (`x-braavo-pairing-handle`), JSON body,
`Cache-Control: private, no-store`. Missing or bad bearer token 401, missing
`approval:decide` 403; every other refusal is a uniform 404 with no reason.
Rate limit 60 requests per minute per account.

## Desktop (owner session) deposits

`POST /deposit` `{ approvalId, mediaType: "image/png", redacted: true, pngBase64 }`

- The caller must be the grant's owner pairing session; the grant must be
  unrevoked, desktop, PENDING, undecided, unconsumed and unexpired.
- Bytes: strict PNG, at most 512 KiB, at most 2048×2048, 8-bit, no
  interlace, every chunk CRC-checked, one IHDR first, consecutive IDATs, IEND
  last, no trailing bytes, and only `IHDR PLTE tRNS sRGB pHYs IDAT IEND` with
  their fixed or bounded sizes (no text, EXIF, time, ICC, gamma). Redaction (masking secrets)
  is the producer's job **before** hashing; `redacted: true` is its attestation.
- **The SHA-256 of these exact bytes must equal the signed click's
  `pngSha256`** (checked at deposit against the locked review). Deposit only
  after the phone claim (the grant has `claimedAt`).
- Write once per grant. Lifetime = min(grant expiry, 60 s). Ephemeral Redis
  key with `PX` TTL; never in the database, logs or notifications.
- `201 { version, approvalId, pngSha256, expiresAtMs }`.

`POST /revoke` `{ approvalId }`: the depositing owner session withdraws the
frame (new capture, Stop, handoff, cancellation).

## Phone (claimed phone session) reads

`POST /:approvalId/frame` with body `{}`.

Served only when, in this request: the grant is locked live for this exact
phone session after the claim (`readPairedReview`: host relay active, owner
and phone pairing sessions, enrolled key, nonce, expiry), the click parses
with an `assignment`, the stored record matches approvalId, tenant, owner and
phone session, action hash, nonce and the signed `pngSha256` (re-hashed), the
DB clock is before min(frame, grant, click) expiry, and the execution
assignment named by the click (`localTaskId`) is live at exactly the signed
assignment revision, computer, connection, work session, run, step and
attempt, with the host run in the grant's company and pipeline (tenant-role
probe; writes nothing). The phone's decision removes the frame
(`approval/paired-approval.ts`); a revoked grant drops it on the next read. After
a sign-out of either side nobody can read it from that moment, and its bytes end
by TTL (at most 60 s after the deposit). The same holds when the desktop app crashes:
the assignment is no longer live once its lease ends (15 s). The click's host run
must differ from the approval run.

Response:

```json
{
  "version": "approval-frame.v1",
  "serverNowMs": 0,
  "frame": { "mediaType": "image/png", "pngBase64": "…", "pngSha256": "…", "width": 16, "height": 10, "expiresAtMs": 0 },
  "binding": { "…37 keys with windowTitle and background, exactly mobile lib/computerPreview.ts Binding…": "" },
  "scope": { "pairedSession": "verified", "assignment": "live" }
}
```

`binding` values come from the locked grant and the signed click, never from
the frame record. `scope` is display evidence only; it is not a decision,
spend or dispatch authority. `consume_computer_click` rechecks everything
under lock at spend.

## Not covered here

- The desktop's side (redact, hash, deposit after the phone's claim, revoke on Stop,
  handoff or a new capture) and the phone's side (check the hash, show, forget at
  `frame.expiresAtMs`) live in their own repos.
- Vector frames: not offered; PNG only.
