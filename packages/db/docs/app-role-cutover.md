# Restricted runtime database role (BRA-174): design and cutover

Status: **design; step 1 tooling is on main, the rest is still design**. Nothing in this
document was run against production by its author. Every step that touches the live
database or the host configuration needs Orchestration approval, and the role's password
is the founder's (it is never written in the repository, a log or a chat; this document
names variables and roles only).

On main today: the workflow `.github/workflows/ops-app-role-setup.yml` (step 1: creates or
hardens the `NOLOGIN` role, modes `check` and `apply`) with `scripts/app-role-setup-remote.sh`,
`packages/db/scripts/app-role-verify.expected-nologin.txt`, `packages/db/scripts/app-role-smoke.sql`,
`packages/db/scripts/restore-with-grants.sh`, and the PostgreSQL 16 `aicos_app` steps in
`.github/workflows/ci.yml`. Still design only: the password, the `LOGIN` change and the
switch of the API connection (step 2; `scripts/app-role-cutover-remote.sh` does not exist on
main yet, so it is planned), and everything that depends on #281.

Builds on the RLS phase 2 migrations of PR #281 (draft, **not on main yet**: every mention of #281, the fail-closed key, FORCE, `docs/rls-phase2.md` and `rls_phase2_fail_closed_switch` below is valid **when #281 merges**; the pgTAP suite `packages/db/tests/rls/` is already on main) and replaces the
role-creation block of `docs/security/tenant-rls-stage2-runbook.md`.

## 1. Why

Live read-out (BRA-159, `ops-readonly-probe` mode `rls-readout`, run 46723354259, 2026-12-01):

| Fact | Value |
|---|---|
| API connects as the same role as the probe (owner `aicos`) | `api_db_user_matches_probe_role=true` |
| That role | superuser **and** BYPASSRLS, owns 68/68 tables |
| FORCE ROW LEVEL SECURITY | 0 tables |
| A separate application role | does not exist |

At the time of this reading, the API bypassed row-level security. Tenant separation
relied on the application’s `where tenantId` filters alone. See §10 for the current
repository inventory and the change in how the probe counts tables. A superuser
connection can alter the schema, read the migration ledger and use superuser-only features
(server-side file and program access).

What the cutover gives, and what it does not:

- **Gives:** a missing or wrong tenant filter in application code is caught by the
  policies on every bound query (the database refuses the cross-tenant row); the runtime
  can no longer alter or drop objects, read the ledger, create roles or use superuser
  features.
- **Does not give:** protection against an attacker who can run arbitrary SQL through the
  application's connection. The tenant is a session setting the application itself writes
  (`set_config('app.tenant_id', ...)`), so such an attacker can set it to another tenant.
  Closing that needs a different design (a tenant-bound credential or signed context); it
  is out of scope here and "RLS is on" must not be read as covering it.

## 2. The runtime role

`aicos_app`: `LOGIN` (only at the end of the cutover), `NOSUPERUSER`, `NOBYPASSRLS`,
`NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOINHERIT`, member of no role (so it can
never inherit the owner's rights), owner of nothing (no table, sequence, function, schema
or database). Created and re-asserted by `packages/db/scripts/app-role-setup.sql`
(owner-run, idempotent, no secret, role left `NOLOGIN`). Besides granting, it withdraws
what must not be there: memberships in other roles, `TRUNCATE`/`REFERENCES`/`TRIGGER` and
sequence `UPDATE` (also from the default privileges), and `CREATE` on the database and
schema. It does not reset role-level settings (reported by `app_role_guc_settings`), does
not touch `PUBLIC`, and cannot remove a membership that another grantor gave (PostgreSQL
16 and later: it shows up as `app_role_memberships` above 0). The scripts were first
exercised on PostgreSQL 18.6; the CI job now also runs them on the production image family
(`pgvector/pgvector:pg16`, throwaway container), not on the live server. The
`rls_phase2_fail_closed_switch` migration (#281, when it merges) creates the same `NOLOGIN` role and grants, so
running both in either order is harmless.

## 3. Privileges

| Object | Granted | Not granted, on purpose |
|---|---|---|
| database | `CONNECT` | `CREATE` (`TEMPORARY` comes from `PUBLIC`; the runtime does not use temp tables) |
| schema `public` | `USAGE` | `CREATE`: revoked from the role explicitly, but it can still arrive through `PUBLIC` (default only up to PostgreSQL 14; the production image is `pgvector/pgvector:pg16`, and **how the live database was created is not verified**). `app_role_schema_create` and `public_can_create_in_schema` report it; if either is `true`, the founder-gated operator runs `REVOKE CREATE ON SCHEMA public FROM PUBLIC` after recording the privilege snapshot (stage 2 runbook, preflight section), because it affects every role |
| every table | `SELECT, INSERT, UPDATE, DELETE` | `TRUNCATE`, `REFERENCES`, `TRIGGER`, ownership |
| `_prisma_migrations` | nothing | the runtime has no use for the migration ledger (checked: no runtime code reads it) |
| sequences | `USAGE, SELECT` (`nextval`, `currval`) | `UPDATE` (`setval`) |
| tables and sequences created later | covered by `ALTER DEFAULT PRIVILEGES` for the migration owner | — |

What the runtime code needs beyond DML was checked statically (`packages/api`, `memory`,
`core`, `integrations`, `braavo-core`): no `CREATE`/`ALTER`/`DROP`/`TRUNCATE`/`COPY`/
`LISTEN`, no catalog reads. It does use `pg_advisory_xact_lock` (`lib/pushOwnership.ts`,
`modules/run/chat-reply.ts`; allowed for any role), `set_config('app.tenant_id' | 'app.system_scope', …, true)`
(any role may set a custom GUC), `SAVEPOINT` through `$executeRawUnsafe`
(`modules/run/receipt.ts`, `transition.ts`), and a raw `INSERT … ON CONFLICT … ::vector`
(`packages/memory/src/embedding.ts`, the `$executeRaw` insert). pgvector's type, operators and functions are
`PUBLIC`-executable. **Not verified on a real instance**: the real API against a
database as `aicos_app` (see §8, step 2).

## 4. Migrations keep the owner role

`ENV/compose.prod.yaml` already separates the two connections: `MIGRATE_DATABASE_URL`
always carries the owner (`aicos`) and is consumed only by the deploy script's migrate step
(`run_candidate_migration` in `scripts/deploy-platform.sh`, the `prisma migrate deploy` step);
`DATABASE_URL` for the `api` service, and for the optional `worker` service, is
`${RUNTIME_DATABASE_URL:-<owner URL>}`. So the switch is one host-level variable and no code change. The backup service dumps as
`aicos` (`PGUSER`), unaffected (and `pg_dump` must keep using a superuser or BYPASSRLS role
once FORCE is on). Anything else that connects as the owner — the read-only probe,
owner-run maintenance scripts, ad-hoc
`psql` — is unchanged.

## 5. Prisma and the connection pool

- **URL shape.** `RUNTIME_DATABASE_URL` replaces the whole default URL, which carries the
  pool settings. It must keep them or the pool silently drops to Prisma's default
  (`2 × CPU + 1`, a regression):
  `postgresql://aicos_app:<PASSWORD>@postgres:5432/aicos_prod?schema=public&connection_limit=20&pool_timeout=15`
  (`<PASSWORD>` is the secret; the host is the compose service name, same as the owner
  URL). The host `.env` is read by compose, which interpolates `$` in values: generate the
  password as hex or alphanumeric only (for example 48 hex characters), so neither `$` nor
  URL reserved characters occur. Later deploys use `--env-file .env` and recreate `api ui`
  (and `worker` when `SEPARATE_WORKER=true`; the `compose up -d --no-deps api ui [worker]`
  steps of the cutover and rollback functions in `scripts/deploy-platform.sh`), so **the
  first deploy after the variable is set switches the API (and the worker) by itself**: set the variable only inside the approved switch window
  (§8 step 3), never ahead of it.
- **No extra connections in the default topology.** One API container, one pool of 20,
  same as today; two roles share the server's `max_connections`. The optional `worker`
  service (`ENV/compose.prod.yaml`, started only when the host `.env` sets
  `SEPARATE_WORKER=true`, see `scripts/deploy-platform.sh`) reads the same
  `RUNTIME_DATABASE_URL` with the same default pool settings. With it on, the worker
  moves to `aicos_app` in the same window and there are two pools of 20 (up to 40
  connections for the runtime role; this is the 40 below). Whether the live host has
  `SEPARATE_WORKER=true` is not verifiable from the repository: verify at cutover time
  (read-only). Optional hardening (decision for Orchestration):
  `ALTER ROLE aicos_app CONNECTION LIMIT 40` (sized for two pools of 20) so a runaway pool cannot starve the owner
  and backup connections. Not in the setup script.
- **Per-query cost.** Every tenant-scoped query already sets the tenant with
  `set_config(…, true)` in a transaction (`packages/api/src/lib/db.ts`); that is the same
  with either role. What changes is that the planner now applies the policy expressions
  (`rls_open() OR tenant_id = current_tenant_id()`, or an `EXISTS` through
  `companies`/`runs` for tables without their own `tenant_id`). Those join-through
  policies are the part worth measuring (BRA-017 p95 run).
- **Restart.** Pooled connections keep the old identity: the API must be restarted
  (recreated) after the variable changes, and after any `ALTER DATABASE … SET` change.
- **Failure signature.** A missing grant shows as SQLSTATE `42501` ("permission denied
  for table …") in the API log. A write that a policy rejects is `42501` as well ("new row
  violates row-level security policy"), and a policy that is stricter than the code can
  also show as an empty read result. So `42501` is not only a missing grant; read the
  message. How Prisma surfaces these in the API log was not verified. Watch all three
  during the switch (§8).

## 6. System paths and background jobs

The role switch does **not** need the system-scope binding, because the fail-closed key
stays off (default; `rls_open()` is true when no tenant is bound and the key is off). With
the key off:

| Path class | Tenant bound? | Under `aicos_app`, key off |
|---|---|---|
| request handlers (`tenantTx`, extended `prisma` with a tenant context) | yes | filtered by the policy to that tenant (new: today the owner bypasses it) |
| login/refresh, OAuth callbacks, webhooks, billing/IAP notifications, workers and cron declared with `runWithoutTenant` | no | admitted, as today (`rls_open()` through "no tenant, key off"); only the privilege limits of §3 apply |
| run executor / queue workers that bind a run's tenant | yes | filtered to that tenant |
| raw SQL on the shared client outside `tenantTx` (`$executeRaw*` / `$queryRaw*`, e.g. the memory embedding insert in `packages/memory/src/embedding.ts`) | **no**, even inside a tenant request: the tenant extension does not wrap raw queries (`packages/api/src/lib/db.ts`, the `$allModels` handler) | admitted while the key is off; must move into `tenantTx` or declare system scope before the key is turned on |

Consequences, in order of importance:

1. The only behaviour change for working code is on **bound** queries: any bound query that
   legitimately needs another tenant's rows (a shared catalogue, an invitation or token
   lookup made while a different tenant is bound, a cross-tenant referral or marketplace
   read) will now see fewer rows or fail on write. The pgTAP and `cross-tenant.test.ts`
   suites cover the policy shapes as `aicos_app`; they do not prove every production code
   path, so the canary of §8 and the log watch are the real check.
2. Turning the fail-closed key **on** is a later, separate step. Its precondition is the
   system-scope binding (`app.system_scope`, flag `RLS_BIND_SYSTEM_SCOPE`, default off;
   the code is on main in `packages/api/src/config/env.ts` and `lib/db.ts`) so that every system path declares itself,
   plus the unbound-path inventory of BRA-121. That is not part of this cutover.
3. After FORCE (`rls_force` migration) a table owner that is **not** a superuser or
   BYPASSRLS role is filtered too, and then the owner's maintenance scripts need
   `SET LOCAL app.system_scope = 'on'` while the key is on (`docs/rls-phase2.md`, #281, when it merges). The
   live owner `aicos` is a superuser (read-out), which FORCE does not filter, so today
   this applies only if the owner role is later demoted. The runtime role is unaffected
   either way because it is already filtered.

## 7. Expected `rls-readout` values

The table holds the schema and counting rules of the 2026-12-01 reading (§1) fixed
to illustrate the effect of the role change alone. The probe connects as the owner
throughout. Use §10 to compare counts from the current probe and `app-role-verify.sql`.

| Row | 2026-12-01 baseline | After the role exists (NOLOGIN) | After the API switch |
|---|---|---|---|
| `api_db_user_matches_probe_role` | `true` | `true` | **`false`** |
| `probe_role_superuser` / `probe_role_bypassrls` | `true` / `true` | same | same (the probe stays the owner) |
| `app_role_exists` | `false` | `true` | `true` |
| `app_role_login` | `false` | `false` | **`true`** |
| `app_role_superuser` / `app_role_bypassrls` | `false` / `false` | `false` / `false` | `false` / `false` |
| `tables_owned_by_connection_role` | 68 | 68 | 68 (counts the probe's role, not the API's) |
| `tables_rls_enabled` / `tables_rls_forced` | 51 / 0 | 51 / 0 | 51 / 0 (RLS state is not changed by the role) |

Rows only `app-role-verify.sql` has (proposal for a read-out mode; the probe workflow
is not changed here): after the setup script and again after the switch,
`app_role_inherit=false`, `app_role_memberships=0`, `app_role_guc_settings=0`,
`app_role_owned_objects=0`, `app_role_db_connect=true`, `app_role_db_create=false`,
`app_role_schema_usage=true`, `app_role_schema_create=false`,
`public_can_create_in_schema=false`, `app_role_tables_missing_dml=0` (a table counts as
missing when ANY one of SELECT/INSERT/UPDATE/DELETE is absent), `app_role_tables_extra_privs=0`,
`app_role_ledger_access=false`, `app_role_sequences_missing=0` (USAGE or SELECT absent),
`app_role_sequences_update=0`, `app_role_default_acl_tables=true`,
`app_role_default_acl_sequences=true` (both for the migration owner's default privileges).
Any other value is a stop (§8). The `api_db_user_matches_probe_role` row is printed by
`.github/workflows/ops-readonly-probe.yml` (`true` when the API's database user equals the
probe's role, `false` otherwise, `unavailable` when it cannot be read). The live figures in
§1 come from the read-out run cited there, not from a file in this repository.

Recalculate the counts before each separately approved policy change. For example,
adding RLS to `email_suppressions` alone would bring the repository inventory in §10
from 52 to 53 enabled tables. Count forced tables separately from enabled tables.
PostgreSQL 17 and later add a `MAINTAIN` table privilege
that the setup and verify scripts neither revoke nor count; it does not exist on the
production PostgreSQL 16.

## 8. Cutover and rollback (proposal; each live step needs approval)

Preconditions: BRA-123 backup in place and BRA-007 restore rehearsal evidence; a quiet
window; the previous `RUNTIME_DATABASE_URL` state (unset) recorded.

1. **Role (owner, once).** Done through the workflow `ops-app-role-setup.yml`: first mode
   `check` (writes nothing; guards and the verify reading), then mode `apply`, each run
   separately approved and typed with the approved commit SHA. `apply` passes only when
   the verify output equals `app-role-verify.expected-nologin.txt` line for line, so the
   role is checked while it is still `NOLOGIN` (§7 column "after the role exists",
   `app_role_login=false`); if the schema `CREATE` rows are `true`, resolve them first
   (§3). Running `app-role-setup.sql` and `app-role-verify.sql` by hand with `psql` as the
   owner remains only as a fallback. Then (step 2 of the tooling, not on main yet) `\password aicos_app` (founder, interactive) and
   `ALTER ROLE aicos_app LOGIN;`, and run the verify script again: the only value that
   changes is `app_role_login=true`.
2. **Disposable rehearsal (before production).** Against a throwaway PostgreSQL 16 with all
   migrations: create the role with the script, then run the suites as the role. The
   variables, as the CI steps for `aicos_app` in `.github/workflows/ci.yml` set them: the
   API DB tests (`pnpm --filter @ai-company-os/api test:db`) need `TEST_DATABASE_URL`
   (schema owner: seeds and assertions) and `TEST_RUNTIME_DATABASE_URL` (`aicos_app`, the
   code under test); `packages/api/src/lib/pushOwnership.postgres.test.ts` needs
   `F02_DATABASE_URL` pointing at `aicos_app` and `F02_DATABASE_IS_DISPOSABLE=1`
   (`F02_DATABASE_URL` alone, or a connection as the owner, would not exercise the
   restricted role). That file is not part of `test:db`; run it with
   `pnpm --filter @ai-company-os/api exec vitest run src/lib/pushOwnership.postgres.test.ts`.
   The cross-tenant matrix (`pnpm --filter @ai-company-os/api
   test:xtenant`) needs `XTENANT_DATABASE_URL` pointing at `aicos_app` (when unset the
   matrix is skipped; CI also sets `XTENANT_SEED_DATABASE_URL` to the owner and
   `REQUIRE_XTENANT_MATRIX=1`). Skip gates: CI makes a silent skip a failure with
   `REQUIRE_DB_TESTS=1`, `REQUIRE_APP_ROLE_TESTS=1` and `TEST_REDIS_URL` (test:db),
   `REQUIRE_F02_DATABASE_MATRIX=1` (F02 file) and `REQUIRE_XTENANT_MATRIX=1` plus
   `REQUIRE_XTENANT_SEED_OWNER=1` (matrix). Set the same ones in a manual rehearsal,
   otherwise the files skip silently and a green run proves nothing. CI already runs this on a throwaway PostgreSQL 16 image;
   that run is the rehearsal evidence for the database side. A rehearsal of the real API
   process as `aicos_app` was not done.
3. **Switch (one window; secret and restart together).** The founder puts
   `RUNTIME_DATABASE_URL` (shape and password rules in §5) into the host `.env` and the API
   container is recreated (`compose up -d --no-deps api`, as the deploy script does for
   `api ui`) in the same window; if `SEPARATE_WORKER=true` is on, the `worker` service is
   recreated too (it reads the same variable) and is watched like the API: a later deploy would pick the variable up anyway, so it is
   never set ahead of the switch. Immediately: `GET /health`, `app-role-verify.sql`, the
   `rls-readout` run (`api_db_user_matches_probe_role=false`).
4. **Watch (30 min, then daily for a week).** API log for SQLSTATE `42501`, 5xx rate,
   empty-result reports on bound endpoints, pool timeouts; own-tenant create/read/update/delete
   as two test tenants, and the cross-tenant negatives of the stage 2 runbook matrix.
   There is one API container (plus the worker when it is on), so there is no separate canary instance: the rollback is the canary.
5. **Stop conditions (any one):** `42501`, a 5xx increase, a missing own-tenant row,
   a pool-timeout increase, an unexpected value in §7. → rollback.

**Rollback (about two minutes, no data change):** remove (or comment) `RUNTIME_DATABASE_URL`
in the host `.env` (it must stay removed: a later deploy would switch again), recreate the
API container, and the `worker` service when it is on (both fall back to the owner URL
together), confirm
`api_db_user_matches_probe_role=true`. Optionally `ALTER ROLE aicos_app NOLOGIN;`. The role,
grants and policies stay for review; nothing is dropped. FORCE and the fail-closed key are
separate steps with their own rollbacks (`docs/rls-phase2.md`, #281, when it merges).

## 9. Risks and decisions

- **Bound cross-tenant reads (§6.1)** are the real unknown; mitigation is §8 steps 2 and 4.
- **After a restore (BRA-007, disaster recovery).** The backup is `pg_dump --no-owner
  --no-acl` of one database: roles, grants and default privileges are not in it, and the
  restored objects belong to the restoring role. After a restore the role may be missing or
  grantless: re-run `app-role-setup.sql` as the restoring owner, set the password again
  (`\password`, then `LOGIN`), and verify. The restore runbook on `main`
  (`docs/runbooks/backup-restore.md`) already says that grants are not restored; the
  helper `packages/db/scripts/restore-with-grants.sh` is on main for this.
- **Not verified:** that `pg_hba` lets `aicos_app` connect from the docker network (the
  same rule as the owner is assumed); the real API as `aicos_app` (§8 step 2); how Prisma
  logs `42501`.
- **Order versus migration 1.** The role can be created by hand first (this document) or by
  migration 1; the read-out recommends role first (migration 1 and FORCE are pointless while
  the API is a superuser). The script is compatible with the migration either way.
- **`CONNECTION LIMIT`** for the role: decision (§5).
- **Password rotation** and where the secret lives are the founder's; the role has no
  password until step 1.
- **Not covered here:** policy changes for the tables in §10, the fail-closed
  key, NOT NULL on `runs.tenant_id` / `approvals.tenant_id`.

## 10. Row-level security inventory (YENI-14)

Of the **67 application tables**, **52** have RLS enabled and at least one policy.
Of the **15 without RLS**, **4** await policies and **11** have documented exemptions.
These counts come from the Prisma schema and migrations. The role switch alone
does not change them.

### Tables without RLS

| Status in [rls-exemptions.json](../rls-exemptions.json) | Access model | Tables |
|---|---|---|
| Pending (YENI-14b) | Direct tenant ownership through `tenant_id` | `email_suppressions` |
| Pending (YENI-14b) | Private and shared catalog entries with nullable `publisher_tenant_id`. Preserve visibility, approval and install or rating updates. | `company_templates`, `connectors` |
| Pending (YENI-14b) | Cross-tenant referral codes link `referrer_tenant_id` to an optional `referred_tenant_id`. | `referrals` |
| Exempt | Global benchmark catalog and results | `bench_suites`, `bench_runs` |
| Exempt | Provider delivery and deduplication records | `stripe_webhook_events`, `iap_webhook_deliveries` |
| Exempt | Erasure markers and push token coordination | `erasure_tombstones`, `push_token_fences` |
| Exempt | Global skill registry, including reports and revocations | `skill_publishers`, `skill_packages`, `skill_versions`, `skill_reports`, `skill_revocations` |

The registry exemption includes `skill_reports`, `skill_publishers` and `skill_versions`,
which the earlier design left under separate policy proposals. An exemption does
not grant public access. Application authorization still applies.

### Reconciling the historical count of 17

The reading in §1 included the Prisma migration ledger. The current
[probe](../../../.github/workflows/ops-readonly-probe.yml) excludes
`_prisma_migrations` from its table counts and reports `prisma_ledger_present`
separately (BRA-175). The [role verification query](../scripts/app-role-verify.sql)
still counts every ordinary table in `public`.

| Scope | Total | RLS enabled | Without RLS |
|---|---:|---:|---:|
| Historical reading in §1, including the ledger | 68 | 51 | 17 |
| Current repository, application tables only | 67 | 52 | 15 |
| Same repository with the ledger present and no other tables | 68 | 52 | 16 |

The other change is the [tenants migration](../prisma/migrations/20261212100000_tenants_delete_policy/migration.sql)
(BRA-359). It enabled RLS on `tenants` without forcing it. Only `DELETE` is restricted
to the bound tenant's row. `SELECT`, `INSERT` and `UPDATE` remain open under those policies.
The repository counts do not establish which migrations are live.

### Keeping the inventory current

Run `node scripts/check-rls-coverage.mjs` from the repository root. The check reports
pending policies separately and allows them to pass. The [pgTAP catalog test](../tests/rls/00_catalog.test.sql)
pins the same 15 names. Its separate check for columns named `tenant_id` or `company_id`
finds only `email_suppressions` among them because the other three pending tables use
the publisher and referral columns above.

When adding a policy, remove its pending entry, update the catalog expectations and
test the intended access in the same change. RLS migrations require a separately
reviewed deployment exception under the [deployment gate](../../../scripts/deploy-platform.sh).
