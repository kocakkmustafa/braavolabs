# Site permissions HTTP contract (BRA-474 ONY-06 c)

Mounted at `/api/v1/site-permissions/v1` (`site-permission-router.ts`). For the desktop `SiteReadHost` (BIL-03, `src/site-read-host.ts` `SiteTrustTransport`) and site session (BIL-09).

- **404 for every path** while `EXECUTOR_CONTRACT` (with its prerequisites) or `EXACT_ACTION_APPROVAL` is off. Both are OFF.
- Owner access token required (`authMiddleware`). Tenant and user come only from the token; a body that names `tenantId` or `userId` is refused (400, strict bodies).
- `POST`, `Content-Type: application/json` only (415 otherwise). Responses are `Cache-Control: private, no-store`. Rate limit 300/min per user.
- `policyRevision` is the tenant's server epoch (`permission_policy_epoch()`), read in the same transaction as the answer. It rises on every authority change (users, company members, companies, agents, MCP bindings, grants, preferences). It is **tenant-wide** (as delivered; finer granularity is a founder product decision). A client must treat any rise as "re-fetch the list and principal".
- Nothing here grants. A permission is minted only by `claimPermission` inside the supervised operation, from a decision whose channel was stamped by the decide route.

## POST /list
Body: `{ "after"?: decisionId, "context"?: { companyId, agentId, runId, planVersion } }`

```json
{
  "policyRevision": "42",
  "principal": { "tenantId", "userId", "companyId", "agentId", "runId", "planVersion",
                 "role": "OWNER|ADMIN|MEMBER", "authorizationRevision", "policyRevision" } | null,
  "entries": [ { "decisionId", "duration": "task|always", "surface": "desktop|cli|phone",
                 "expiresAt": <ms>, "verified": true, "origin", "toolName": "browser.read",
                 "companyId", "agentId", "runId": "<id>|null" }
             | { "decisionId", "duration", "surface", "expiresAt", "verified": false } ],
  "truncated": false, "next": null
}
```

- Only the caller's own unrevoked, unexpired standing permissions (`listSitePermissions`), at most 200 per page; continue with `after: next`.
- `principal` (only with `context`) is what a grant must match right now: `authorizationRevision` is the role snapshot of that run (`observePermissionRole`, share-locked), `role` the user's role. `null` when the caller is not a live member for that run, company and agent.
- `verified` means the record matches its decision, not that it is usable now. `verified: false` rows are listed so their owner can revoke them.
- BIL-03 `listTrustedSites` builds its `{ principals: [principal], grants }` snapshot from this answer; the action hash and `what` stay client-side bindings checked by `/check`.

## POST /check (per read)
Body: `{ "decisionId", "authority": { companyId, agentId, runId, planVersion, role, authorizationRevision, policyRevision, toolName: "browser.read", origin, baseline, restriction, mode, costMicros, thresholdMicros } }`

Answer: `{ "allowed": boolean, "policyRevision" }`. `checkPermission` re-derives the role snapshot, the epoch, the stored scope hash, the decision channel and expiry; any mismatch is `allowed: false`. A stale `policyRevision` or `authorizationRevision` is `false`: re-list and re-ask.

## POST /revoke
Body: `{ "decisionId" }`. Answer: `{ "revoked": boolean, "policyRevision" }`.

Actor-only: needs no current role, so a demoted user can still revoke their own grant. `revoked: true` once; another user's or an already revoked decision is `false`. Each revoke writes `activity_log` (`site_permission.revoke`). The next `/check` of that decision is `false` (revocation is read directly). Revoke does **not** bump the epoch yet: that needs a trigger (schema request ONY-06-c R2, with the tenant-wide caveat).

## Not yet (gaps)
- Phone decisions: `commit_signed_paired_decision` does not stamp `decided_channel = 'phone'` (schema request ONY-06-c R1); phone once/task stay unclaimable (fail closed). The paired review path carries only SPEND actions today.
- Revoke epoch bump (R2). Desktop wiring of this transport (BIL-03/BIL-09).
