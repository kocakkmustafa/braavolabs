# ENT-03 · Skill install authority (platform side)

BRA-483 · 2026-12-21 · flag `SKILL_INSTALL_AUTHORITY` (OFF) · module `packages/api/src/modules/skill-install/`

## Problem

The CLI install, update and recover path (`cli src/daemon/skill-market.ts`, `authorize()`, Codex #154) installs a registry skill only when:

- the package verifies against the pinned registry key,
- an exact g28.v1 decision is present,
- a single-use approval of exactly that decision is present,
- the signed current revocation list is present, and the decision's `revocationsHash` names it.

Its `installAuthority()` returns `undefined`, because the platform had none of these three:

1. a permission source for registry skills,
2. a trusted issuer,
3. a pinned registry public key.

This document covers 1 and 2. Item 3 is the founder's (EK3-01 custody) and is not touched here.

## 1. Permission source for registry skills

**Where permissions live.** A skill declares them in the `permissions:` line of its `SKILL.md` frontmatter, comma separated:

```
---
name: weekly-report
description: Writes the weekly report
permissions: web.read, files.write
---
```

**Why this is trustworthy without a new column or a manifest format change:**

- `SKILL.md` is a file of the bundle. The registry-signed manifest (`manifestFor`) carries the bundle's SHA-256 and every file's path, size and hash.
- A moderator approved exactly these bytes, or a trusted publisher's release was approved automatically.
- So the list is publisher-declared, registry-reviewed and signature-bound.
- The CLI already holds the verified files and can read the same line itself.
- Versions signed before this change have no line. They have no permission source, so the issuer refuses them (fail closed). Re-publishing with the line fixes that.

**Vocabulary.** Identifiers are checked with the EK3-06 bundle schema (`microAppBundleSchema.shape.skillRequests`). EK3-02 uses the same rule for micro-app connector tools, so the vocabulary is reused, not duplicated. The issuer refuses any of these:

- a missing or empty line, or more than one `permissions:` line,
- an empty item,
- a duplicate (case-insensitive),
- an unsafe identifier.

**How `scope.permissions` is checked.**

- The declared list is a ceiling, not a grant.
- The CLI sends the permissions the user reviewed locally (its g28.v1 `permissionReport`).
- The issuer grants only when that set equals the declared set exactly (case-sensitive, order free). A skill cannot be installed "with fewer permissions", because a prompt skill cannot be partially enforced.
- The decision returns the declared list in declared order.

**Who may grant.** ENT-01 organization authority at tenant level: the token's user, read now from `users` under `tenantTx`, must currently be tenant `OWNER` or `ADMIN`. The token's role claim is never used.

The organization authority for connector tools (ENT-01 / ONY-06 `readToolAuthority`) is a per-tool restriction snapshot for a company, agent and installation. It has no skill concept, so this item does not overload it.

## 2. Trusted install issuer

Mounted at `/api/v1/skill-install/v1`.

- Returns 404 while the flag is off. When it is on, the database store is used without further wiring.
- Needs authentication. Responses are `private, no-store`. The rate limit is 30 requests per minute per user.
- Every refusal is the same `409 {"error":"refused"}`.

### `POST /decisions`

Request body:

```json
{ "operation": "install|update|recover", "target": "<name>", "version": "<semver>",
  "sha256": "<bundle hex>", "manifestHash": "<sha256(signedManifest) hex>",
  "permissions": ["…"] }
```

The server checks all of the following from its own records:

- **Authority:** the token's user is current organization authority.
- **Registry row:** the version is `APPROVED`, its publisher is `ACTIVE`, and the row's `sha256` and `sha256(signedManifest)` equal the request.
- **Signature:** the stored signed manifest verifies with the server's own registry key (`signingConfigured()`, otherwise refused).
- **Bundle:** the bundle hashes to the signed SHA-256, and every file matches the signed path, size and hash.
- **Permissions:** the permission source is read from the signed `SKILL.md` and compared as above.
- **Scan:** the scanner (`scanBundle`) runs again now and must find nothing at `review` or `block` level. `scanRevision` is `skill-scan.v1:<digest of findings>`.
- **Revocations:** the current signed revocation list (`currentRevocations()`, the same list as `GET /skills/revocations`) verifies, and the target is not in it by name with the same version or the same SHA-256.
- **Policy revision:** `policyRevision` is a digest of the principal, the user's role and row revision, and the version row (id, state, review time, signature) and publisher (handle, status, verified, official).

On success the reply is `201`:

```json
{ "current": <decision>, "approval": { "id": "<uuid>", "approved": true, "expiresAt": <ms>, "decision": <decision> },
  "revocations": { "issuedAt", "entries", "signedList", "signature" } }
```

- `decision` has exactly the CLI's g28.v1 shape and field order.
- `principal` is `<tenantId>/<userId>`, and `revocationsHash` is `sha256(signedList)`.
- The approval is recorded in the store with the decision's canonical digest and a 5-minute expiry taken from the database clock.

### `POST /consume`

Request body: `{ "id", "decision", "signedList" }`. The steps:

1. The principal must be the caller, and `sha256(signedList)` must equal `decision.revocationsHash`.
2. **Recheck.** The current decision is recomputed. If the revocation list has been re-signed in the meantime (new `issuedAt`) with the same entries, the issued hash is kept. Any other difference refuses, and the approval is not spent.
3. **Spend.** `store.consume({id, tenant, user, decisionDigest})` must return true exactly once. It must be atomic across processes, and it fails for a row that is expired, foreign or has another digest.
4. **Recheck again.** A revocation, demotion or new review that raced the spend still refuses. The approval is then burned, which fails closed.

The reply is `200 {"consumed": true}`.

### Store

`SkillInstallApprovalStore` (`service.ts`):

- `issue(row) → {expiresAt} | null`
- `consume(row) → boolean`

Production uses `prisma-store.ts` over the table `skill_install_approvals` and its two `SECURITY DEFINER` functions (schema batch 3, migration `20261221200000_skill_install_approvals`):

- `issue_skill_install_approval` rechecks that the actor is the tenant's `OWNER` or `ADMIN`, and takes both dates from one database clock reading. A repeated id or any other refusal is `null`.
- `consume_skill_install_approval` spends the row once, bound to tenant, user and decision digest. Concurrent spends wait on the row and exactly one returns true. Any refusal is `false`.
- The runtime role `aicos_app` can read the table under the tenant policy but cannot write it directly. A trigger refuses the write.
- The tenant is bound from the request context, not from the row, so the functions compare two independent values. A call without a tenant context is refused.
- `consume` runs in `READ COMMITTED`. A stricter level would turn a concurrent second spend into a serialization error instead of a refusal.

The migration and then `app-role-setup.sql` (which grants `EXECUTE` to `aicos_app`) must have run before `SKILL_INSTALL_AUTHORITY` is turned on. `SKILL_INSTALL_AUTHORITY` and `SKILL_REGISTRY_PRIVATE_KEY` must also reach the API container: `ENV/compose.prod.yaml` lists its variables one by one; it passes the flag (default `false`) but not the key. With the flag alone, every request is refused because signing is not configured.

### Retention

An approval is deleted 30 days after its `expires_at`, spent or not. `approval-cleanup.ts` calls the `SECURITY DEFINER` function `delete_expired_skill_install_approvals` (migration `20261231200000_skill_install_approval_retention`) when the API starts and then once a day, in batches of 1000. The function takes no argument: the age is fixed in the database and counted on its clock. The `activity_log` entries `skill.install.approved` and `skill.install.consumed` stay.

It runs only with `SKILL_INSTALL_APPROVAL_CLEANUP=true` (default off, independent of `SKILL_INSTALL_AUTHORITY`). Before that: the migration, then `app-role-setup.sql` again, which grants `EXECUTE` to `aicos_app`; `ENV/compose.prod.yaml` passes the variable to the API (default `false`). The first run deletes every approval that is already past its 30 days. Way back: switch it off; deleted rows do not come back.

## What the CLI ENT-03 binding must wire next

These are CLI-side tasks for the next increment; this PR does not change the CLI.

- `installAuthority(target)` becomes async, or is fed by an async prefetch.
- It calls `POST /decisions` with the target and the permissions from its local review, on the official host only, with the signed-in token.
- `current`, `approval` and `revocations` come from the response.
- `consume(id)` calls `POST /consume` with `{id, decision, signedList}` and returns true only for `200 {"consumed": true}`.
- `authorize()` already enforces everything else: exact schema, equality, revocations signature with the pinned key, and expiry.
- The CLI should also check `scope.permissions` against the `permissions:` line of the verified `SKILL.md` it is about to write.
- Desktop shows the same verdict.

## Open gaps (not done here)

- **Pinned key:** `skill-registry-key.ts` stays empty. EK3-01 custody is the founder's decision.
- **Retention:** nothing deletes old approval rows. They go only with their user or tenant.
- **Review-level findings:** a version that a moderator approved despite `review`-level findings is not "clean", so it cannot be installed through this issuer. Allowing it would need a recorded override, which is not designed here.
- **Tenant skill policy:** there is no per-tenant skill allow or deny list. Authority is tenant `OWNER` or `ADMIN` only.
- **Text filter:** the EK3-06 rules also run the micro-app credential and template filters. A skill name or permission containing words such as `secret`, `password` or `token:` has no permission source and is refused (fail closed). The CLI's identifier rules differ slightly; a permission the CLI rejects makes it refuse before it spends the approval.
- **Body size:** `/consume` carries the signed revocation list, so it has its own limit of 8 MB (after the sign-in and the rate limit); every other call stays at 1 MB. The proxy has to allow the same for this one address: the location is in `ENV/nginx/braavolabs.conf` and takes effect only when that file is installed on the server. With a smaller proxy limit a longer list is refused (fail closed).
- **Audit:** `activity_log` rows for issue and consume are written by the two database functions, in the same transaction as the write. The in-memory test store writes none.
- **Activation:** turning the flag on and real organization data are founder steps.
