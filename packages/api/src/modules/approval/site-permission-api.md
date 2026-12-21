# Site permissions HTTP contract (BRA-474 ONY-06 c)

Mounted at `/api/v1/site-permissions/v1` (`site-permission-router.ts`). For the desktop `SiteReadHost` (BIL-03, `src/site-read-host.ts` `SiteTrustTransport`) and site session (BIL-09).

- **404 for every path** while `EXECUTOR_CONTRACT` (with its prerequisites) or `EXACT_ACTION_APPROVAL` is off. Both are OFF.
- Owner access token required (`authMiddleware`). Tenant and user come only from the token; a body that names `tenantId` or `userId` is refused (400, strict bodies).
- `POST`, `Content-Type: application/json` only (415 otherwise). Responses are `Cache-Control: private, no-store`. Rate limit 300/min per user.
- `policyRevision` is the tenant's server epoch (`permission_policy_epoch()`), read in the same transaction as the answer. It rises on every authority change (users, company members, companies, agents, MCP bindings, grants, preferences). It is **tenant-wide** (as delivered; finer granularity is a founder product decision).
- **Fail closed on any epoch rise:** a task/always grant is bound (in its scope hash) to the epoch and role snapshot it was decided under. Once the epoch rises anywhere in the tenant, every earlier grant stops checking for good; re-listing does not revive it. The client must drop such grants and ask the user again. With a tenant-wide epoch this happens often in busy tenants (product decision noted for the founder).
- Nothing here grants. A permission is minted only by `claimPermission` inside the supervised operation, from a decision whose channel was stamped by the decide route.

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

- Only the caller's own unrevoked, unexpired standing permissions (`listSitePermissions`), at most 200 per page; continue with `after: next`.
- `principal` (only with `context`) is what a grant must match right now: `authorizationRevision` is the role snapshot of that run (`observePermissionRole`, share-locked), `role` the user's role. `null` when the caller is not a live member for that run, company and agent.
- `verified` means the record matches its decision, not that it is usable now. `verified: false` rows are listed so their owner can revoke them.
- `check` (verified entries only) is the grant-time binding read from the caller's own decision record: the values `/check` must echo, since the scope hash binds them. `null` when the decision is gone (an "always" restored from durable columns after its run was deleted): such a grant is listed and revocable but can no longer be checked. A grant whose `check.policyRevision` differs from the current `policyRevision` is dead (see above). `actionHash` is the decision's stored action hash (display/binding only; the server re-derives it).
- Mapping to BIL-03 `listTrustedSites` (desktop work, not done here): it expects one principal and grants that all match it. Filter entries to those whose `companyId`, `agentId`, `check.planVersion`, `check.role`, `check.authorizationRevision`, `check.policyRevision` equal `principal` (and, for task, `check.runId === principal.runId`); for "always" use the principal's `runId`. `what` (dom/url) stays a client-side choice. `verified: false` entries do not fit that schema; show them in a separate revoke-only list.

## POST /check (per read)
Body: `{ "decisionId", "authority": { companyId, agentId, runId, planVersion, role, authorizationRevision, policyRevision, toolName: "browser.read", origin, baseline, restriction, mode, costMicros, thresholdMicros } }`

Build `authority` from the entry: `companyId`, `agentId`, `toolName`, `origin` plus every `check` field except `actionHash`; for "always" set `runId` to the current run (same `planVersion`). Any other field (e.g. `actionHash`, `what`, `documentId`) is refused with 400.

Answer: `{ "allowed": boolean, "policyRevision" }`. `checkPermission` re-derives the role snapshot, the epoch, the stored scope hash, the decision channel and expiry; any mismatch is `allowed: false`. `false` after an epoch rise is final for that grant (ask the user again).

## POST /revoke
Body: `{ "decisionId" }`. Answer: `{ "revoked": boolean, "policyRevision" }`.

Actor-only: needs no current role, so a demoted user can still revoke their own grant. `revoked: true` once; another user's or an already revoked decision is `false`. Each revoke writes `activity_log` (`site_permission.revoke`). The next `/check` of that decision is `false` (revocation is read directly). Revoke does **not** bump the epoch yet: that needs a trigger (schema request ONY-06-c R2, with the tenant-wide caveat).

## Not yet (gaps)
- Phone decisions: `commit_signed_paired_decision` does not stamp `decided_channel = 'phone'` (schema request ONY-06-c R1); phone once/task stay unclaimable (fail closed). The paired review path carries only SPEND actions today.
- Revoke epoch bump (R2). Desktop wiring of this transport (BIL-03/BIL-09).
