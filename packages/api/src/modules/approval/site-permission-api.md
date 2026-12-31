# Site permissions HTTP contract (BRA-474 ONY-06 c, d)

Mounted at `/api/v1/site-permissions/v1` (`site-permission-router.ts`). For the desktop `SiteReadHost` (BIL-03, `src/site-read-host.ts` `SiteTrustTransport`) and site session (BIL-09).

- **404 for every path** while `EXECUTOR_CONTRACT` (with its prerequisites) or `EXACT_ACTION_APPROVAL` is off. Both are OFF.
- Owner access token required (`authMiddleware`). Tenant and user come only from the token; a body that names `tenantId` or `userId` is refused (400, strict bodies).
- `POST`, `Content-Type: application/json` only (415 otherwise). Responses are `Cache-Control: private, no-store`. Rate limit 300/min per user.
- `policyRevision` is the tenant's server epoch (`permission_policy_epoch()`), read in the same transaction as the answer. It rises on every authority change (users, company members, companies, agents, MCP bindings, grants, preferences). It is **tenant-wide** (as delivered; finer granularity is a founder product decision).
- **Fail closed on any epoch rise:** a task/always grant is bound (in its scope hash) to the epoch and role snapshot it was decided under. Once the epoch rises anywhere in the tenant, every earlier grant stops checking for good; re-listing does not revive it. The client must drop such grants and ask the user again. With a tenant-wide epoch this happens often in busy tenants (product decision noted for the founder).
- Nothing here grants without the user. A permission is minted only by `claimPermission` (`/claim` below), from a decision whose channel the server stamped: `desktop`/`cli` by the decide route, `phone` from the phone's signed decision (below). A task/always decision made before the user's last revoke cannot be claimed any more.

## POST /list
Body: `{ "after"?: decisionId, "context"?: { companyId, agentId, runId, planVersion } }` (send `{}` for a plain list; a request without `Content-Type: application/json` is 415)

```json
{
  "policyRevision": "42",
  "principal": { "tenantId", "userId", "companyId", "agentId", "runId", "planVersion",
                 "role": "OWNER|ADMIN|MEMBER", "authorizationRevision", "policyRevision" } | null,
  "entries": [ { "decisionId", "duration": "task|always", "surface": "desktop|cli|phone",
                 "expiresAt": <ms>, "verified": true, "origin", "toolName": "browser.read",
                 "companyId", "agentId", "runId": "<id>|null",
                 "check": { "runId", "planVersion", "role", "authorizationRevision", "policyRevision",
                            "baseline", "restriction", "mode", "costMicros", "thresholdMicros", "actionHash" } | null }
             | { "decisionId", "duration", "surface", "expiresAt", "verified": false } ],
  "truncated": false, "next": null
}
```

- Only the caller's own unrevoked, unexpired standing permissions that no later revoke of the caller ended (`listSitePermissions`), at most 200 per page; continue with `after: next`.
- `principal` (only with `context`) is what a grant must match right now: `authorizationRevision` is the role snapshot of that run (`observePermissionRole`, share-locked), `role` the user's role. `null` when the caller is not a live member for that run, company and agent.
- `verified` means the record matches its decision, not that it is usable now. `verified: false` rows are listed so their owner can revoke them.
- `check` (verified entries only) is the grant-time binding read from the caller's own decision record: the values `/check` must echo, since the scope hash binds them. `null` when the decision is gone (an "always" restored from durable columns after its run was deleted): such a grant is listed and revocable but can no longer be checked. A grant whose `check.policyRevision` differs from the current `policyRevision` is dead (see above). `actionHash` is the decision's stored action hash (display/binding only; the server re-derives it).
- Mapping to BIL-03 `listTrustedSites` (done in the desktop's `src/site-permissions-client.ts`): it expects one principal and grants that all match it. Filter entries to those whose `companyId`, `agentId`, `check.planVersion`, `check.role`, `check.authorizationRevision`, `check.policyRevision` equal `principal` (and, for task, `check.runId === principal.runId`); for "always" use the principal's `runId`. `what` (dom/url) stays a client-side choice. `verified: false` entries do not fit that schema; show them in a separate revoke-only list.

## POST /check (per read)
Body: `{ "decisionId", "authority": { companyId, agentId, runId, planVersion, role, authorizationRevision, policyRevision, toolName: "browser.read", origin, baseline, restriction, mode, costMicros, thresholdMicros } }`

Build `authority` from the entry: `companyId`, `agentId`, `toolName`, `origin` plus every `check` field except `actionHash`; for "always" set `runId` to the current run (same `planVersion`). Any other field (e.g. `actionHash`, `what`, `documentId`) is refused with 400.

Answer: `{ "allowed": boolean, "policyRevision" }`. `checkPermission` re-derives the role snapshot, the epoch, the stored scope hash, the decision channel, the caller's revoke counter and expiry; any mismatch is `allowed: false`. `false` after an epoch rise is final for that grant (ask the user again).

## POST /revoke
Body: `{ "decisionId" }`. Answer: `{ "revoked": boolean, "policyRevision" }`.

Actor-only: needs no current role, so a demoted user can still revoke their own grant. `revoked: true` once; another user's or an already revoked decision is `false`. Each revoke writes `activity_log` (`site_permission.revoke`).

**A revoke ends every permission the caller saved so far, not only the named one** (per-user counter, `permission_revoke_epochs`). The next `/check` of each is `false` and `/list` no longer shows them; drop them all in the client and ask the user again. `policyRevision` does not move, and other users of the tenant keep theirs. A read whose check committed before the revoke is not undone.

## POST /request
Body: `{ "context": { companyId, agentId, runId, planVersion }, "origin", "duration": "once|task|always", "surface": "desktop|cli|phone", "phone"?: { relaySessionId, host: "desktop|cli", deviceId, keyId, challengeHash } }`. `phone` exactly with `surface: "phone"`, which also needs the `X-Braavo-Pairing-Handle` of the owner session and never takes `always` (400).

Answer: `{ "asked": { "decisionId", "actionHash", "expiresAt", "phoneApprovalId"? } | null }`. `null` is the one answer for every refusal: no live run of this caller, a caller who may not decide approvals (`approval:decide`), a supervised agent asked for more than `once`, no such phone, a site the phone cannot show exactly (only plain host names). Nothing is left open then. A new question replaces the open one of the same person and run (a client that was restarted can ask again).

- The caller names the site, the duration and where to ask. Role, revisions, mode and every other authority value are read from the server and kept in the approval's metadata, bound by its action hash.
- 10 minutes to answer and claim, 5 on the phone (a question that waits: see below). The permission itself lasts: `once` one read within that time, `task` 24 hours at most, `always` 30 days.
- **On the computer** the asking person decides through `POST /approvals/:id/decide` with the signed client proof of the same surface. An approval without it is 409; a note is 400; a reject needs no proof.
- **The question never decides over the run.** A reject or an expiry does not cancel it, an approval does not start it and an open one does not hold it back (`open-gate.ts`). It is no gate for an n8n control and no obstacle to a playbook either.
- **However it ends, the phone's copy ends with it** (answered elsewhere, replaced, run or scope stopped, expired): the separate `pex_` run is closed, so it does not hold the pipeline's schedule. If the computer just goes away, the next scheduled tick closes that run once its deadline has passed.
- A question closed without an answer leaves an `activity_log` row: `site_permission.closed` (`closedBy` `system:replaced` or `system:not-sent`), or the row of the stop or expiry that closed it. No row names the site. With `APPROVAL_EXPIRY_NOTIFICATIONS` on, an expired question is told to the asking person only.

## POST /claim
Body: `{ "decisionId" }`. Answer: `{ "status": "pending|claimed|refused|used" }`.

`claimed` is said to one call only. For `once` it is the permission for one read (not listed, nothing for `/check`); for `task` and `always` the permission is saved, see `/list`. `pending`: not answered, or answered while the run waits at another gate or is paused. `refused`: rejected, replaced, expired, another person's, role or policy changed since the question, or (`task` and `always` only) given before the user's last revoke. An approved `once` is one read the user just allowed; a revoke of saved permissions does not take it back.

## A question that waits (`site-question-open.ts`, switch `APPROVALS_WAIT`, OFF)
OFF: `/open`, `/withdraw` and `/approvals/:id/paired/site` are 404 and no answer above has a new field. ON:

- `/request` also answers `waits: true` and `shown`. The question stays until the person answers, the computer takes it back, or its run is over. `expiresAt` is then only the end of this opening (10 minutes, on the phone 5 to sign).
- **Choice, hash and number are made at the opening.** `POST /open {decisionId}` (the asking person, surface `desktop` or `cli`) gives `{ "opened": ... | null }`:
  - `{ state: "open", origin, duration, actionHash, expiresAt, shown }`: sign exactly this `actionHash`. Another `shown` than the one on the screen (role, membership or agent changed): show the question again before signing.
  - `{ state: "later" }`: the run waits or is paused; the question stays. `{ state: "over" }`: it is closed. `null`: not open, not theirs, or asked on the phone.
  - A signature over an earlier hash is 409. A yes after its opening ran out is 409 `APPROVAL_OPEN_AGAIN`. A no counts at any age.
- `once` ends with its opening. `task` and `always` count from the opening, not from the day of the question.
- `POST /withdraw {decisionId}` gives `{ "withdrawn": boolean }`: the computer cancelled the question or ends.
- `/claim` can add `over: true` to `refused` (nobody refused: the run is over, or the minutes of the yes ended before the run went on) and `granted: { actionHash, expiresAt, principal }` to `claimed`.
- **Phone:** `POST /approvals/:id/paired/site` with `{}` and the phone's pairing handle gives `{ approvalId }`, a new `p16_` grant to review and sign, or the same one while it can still be signed. 404 for every refusal, also when the computer has not asked `/claim` for a minute: a yes would reach nobody. No push.
- In the approval list the row has the type `SITE_PERMISSION` (also in the run detail) and `siteQuestion: { surface, mine }`, without the site; `POST /approvals/:id/open` answers `blocked: "other_device"`: there it can only be refused.
- Nothing is held meanwhile: no run, no lock, no budget. The hourly look closes a question whose run is over, and one whose asking computer sent no word (`/open`, `/claim`, a new question) for 7 days: its reason is `asker_gone`.

## Phone decisions (`phone-permission.ts`)
1. `/request` calls `requestPhonePermission` for a pending scoped approval with `surface: "phone"`, duration `once` or `task` (never `always`). The phone gets its own `p16_` grant, tool `site.permission.v1`, input `{ op: "allow-site", approvalId, authority, choice }`, on a separate waiting run. With `PAIRED_PRIVATE_PUSH` on, the phone is woken once after the commit; a push that fails changes nothing.
2. The phone reviews and signs it through `/approvals/:id/paired/{review,decide}` like every paired action.
3. After that commit the runtime role copies the verdict once onto the scoped approval (`applyPhonePermission`): channel `phone`, the verified device, the phone's decision time. If the copy fails the permission stays unusable and the same copy can be repeated.
4. From there it is an ordinary permission: claim, `/check`, `/list`, `/revoke`.

No new flag: closed unless the flags of this route, `PAIRED_APPROVAL_OUTBOX` and `PAIRED_PHONE_DECISIONS` are all on (all OFF).

## Not yet (gaps)
- Desktop: the screen, the native check, the native sender of the phone question and the signed decision on the computer exist behind two switches, both off (`docs/site-read.md` there).
- No agent tool asks for a permission by itself yet.
