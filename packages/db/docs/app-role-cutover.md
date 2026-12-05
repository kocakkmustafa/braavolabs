# Restricted runtime database role (BRA-174): design and cutover

Status: **design only**. Nothing in this document was run against production. Every step
that touches the live database or the host configuration needs Orchestration approval, and
the role's password is the founder's (it is never written in the repository, a log or a
chat; this document names variables and roles only).

Builds on the RLS phase 2 migrations of PR #281 (draft, **not on main yet**: every mention of #281, the fail-closed key, FORCE, `docs/rls-phase2.md`, `tests/rls/` and `rls_phase2_fail_closed_switch` below is valid **when #281 merges**) and replaces the
role-creation block of `docs/security/tenant-rls-stage2-runbook.md`.

## 1. Why

Live read-out (BRA-159, run 46723354259, 2026-12-01; `scratch/2026-12-01-braavolabs-gozlem/rls-readout-rapor.md`):

| Fact | Value |
|---|---|
| API connects as the same role as the probe (owner `aicos`) | `api_db_user_matches_probe_role=true` |
| That role | superuser **and** BYPASSRLS, owns 68/68 tables |
| FORCE ROW LEVEL SECURITY | 0 tables |
| A separate application role | does not exist |

So row-level security is not in effect for the API at all: tenant separation rests on the
`where tenantId` filters in the application code alone, and the database is not a second
line of defence. The superuser connection also means that any bug reaching the database
layer can alter the schema, read the migration ledger and use superuser-only features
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
16 and later: it shows up as `app_role_memberships` above 0). The scripts were exercised
on PostgreSQL 18.6 only; the production image is PostgreSQL 16 (not run there). The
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
(`packages/memory/src/embedding.ts:60`). pgvector's type, operators and functions are
`PUBLIC`-executable. **Not verified on a real instance**: the real API against a
database as `aicos_app` (see §8, step 2).

## 4. Migrations keep the owner role

`ENV/compose.prod.yaml` already separates the two connections: `MIGRATE_DATABASE_URL`
always carries the owner (`aicos`) and is consumed only by the deploy script's migrate step
(`scripts/deploy-platform.sh:811`); `DATABASE_URL` for the API is `${RUNTIME_DATABASE_URL:-<owner URL>}`.
So the switch is one host-level variable and no code change. The backup service dumps as
`aicos` (`PGUSER`), unaffected (and `pg_dump` must keep using a superuser or BYPASSRLS role
once FORCE is on). Anything else that connects as the owner — the read-only probe,
maintenance scripts such as `packages/db/scripts/rls-backfill-null-tenant.sql`, ad-hoc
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
  (`scripts/deploy-platform.sh:307`, `:954`), so **the first deploy after the variable is
  set switches the API by itself**: set the variable only inside the approved switch window
  (§8 step 3), never ahead of it.
- **No extra connections.** One API container, one pool of 20, same as today; two roles
  share the server's `max_connections`. Optional hardening (decision for Orchestration):
  `ALTER ROLE aicos_app CONNECTION LIMIT 40` so a runaway pool cannot starve the owner
  and backup connections. Not in the setup script.
- **Per-query cost.** Every tenant-scoped query already sets the tenant with
  `set_config(…, true)` in a transaction (`packages/api/src/lib/db.ts`); that is the same
  with either role. What changes is that the planner now applies the policy expressions
  (`rls_open() OR tenant_id = current_tenant_id()`, or an `EXISTS` through
  `companies`/`runs` for tables without their own `tenant_id`). Those join-through
  policies are the part worth measuring (BRA-017 p95 run, Gözlem).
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
| raw SQL on the shared client outside `tenantTx` (`$executeRaw*` / `$queryRaw*`, e.g. the memory embedding insert, `packages/memory/src/embedding.ts:60`) | **no**, even inside a tenant request: the tenant extension does not wrap raw queries (`packages/api/src/lib/db.ts`, the `$allModels` handler) | admitted while the key is off; must move into `tenantTx` or declare system scope before the key is turned on |

Consequences, in order of importance:

1. The only behaviour change for working code is on **bound** queries: any bound query that
   legitimately needs another tenant's rows (a shared catalogue, an invitation or token
   lookup made while a different tenant is bound, a cross-tenant referral or marketplace
   read) will now see fewer rows or fail on write. The pgTAP and `cross-tenant.test.ts`
   suites cover the policy shapes as `aicos_app`; they do not prove every production code
   path, so the canary of §8 and the log watch are the real check.
2. Turning the fail-closed key **on** is a later, separate step. Its precondition is the
   system-scope binding (`app.system_scope`, branch `chore/rls-system-scope-binding`,
   flag `RLS_BIND_SYSTEM_SCOPE`, default off) so that every system path declares itself,
   plus the unbound-path inventory of BRA-121. That is not part of this cutover.
3. After FORCE (`rls_force` migration) a table owner that is **not** a superuser or
   BYPASSRLS role is filtered too, and then the owner's maintenance scripts need
   `SET LOCAL app.system_scope = 'on'` while the key is on (`docs/rls-phase2.md`, #281, when it merges). The
   live owner `aicos` is a superuser (read-out), which FORCE does not filter, so today
   this applies only if the owner role is later demoted. The runtime role is unaffected
   either way because it is already filtered.

## 7. Expected `rls-readout` values

`ops-readonly-probe` mode `rls-readout` connects as the owner role, so the rows describing
"the probe role" stay as they are; the rows that move are the API/role rows.
`packages/db/scripts/app-role-verify.sql` prints these and more as `key=value`
(booleans and counts only) for any role that can read the catalogs.

| Row | Today (live) | After the role exists (NOLOGIN) | After the API switch |
|---|---|---|---|
| `api_db_user_matches_probe_role` | `true` | `true` | **`false`** |
| `probe_role_superuser` / `probe_role_bypassrls` | `true` / `true` | same | same (the probe stays the owner) |
| `app_role_exists` | `false` | `true` | `true` |
| `app_role_login` | `false` | `false` | **`true`** |
| `app_role_superuser` / `app_role_bypassrls` | `false` / `false` | `false` / `false` | `false` / `false` |
| `tables_owned_by_connection_role` | 68 | 68 | 68 (counts the probe's role, not the API's) |
| `tables_rls_enabled` / `tables_rls_forced` | 51 / 0 | 51 / 0 | 51 / 0 (RLS state is not changed by the role) |

Rows only `app-role-verify.sql` has (proposal for a Gözlem read-out mode; workflow edits
are theirs): after the setup script and again after the switch,
`app_role_inherit=false`, `app_role_memberships=0`, `app_role_guc_settings=0`,
`app_role_owned_objects=0`, `app_role_db_connect=true`, `app_role_db_create=false`,
`app_role_schema_usage=true`, `app_role_schema_create=false`,
`public_can_create_in_schema=false`, `app_role_tables_missing_dml=0` (a table counts as
missing when ANY one of SELECT/INSERT/UPDATE/DELETE is absent), `app_role_tables_extra_privs=0`,
`app_role_ledger_access=false`, `app_role_sequences_missing=0` (USAGE or SELECT absent),
`app_role_sequences_update=0`, `app_role_default_acl_tables=true`,
`app_role_default_acl_sequences=true` (both for the migration owner's default privileges).
Any other value is a stop (§8). The `api_db_user_matches_probe_role` row comes from the
probe workflow merged with #285; it is not in this branch's tree, so the expectation for it
above is taken from that workflow's description, not re-read here. The live figures in §1
come from the Gözlem read-out note (`scratch/2026-12-01-braavolabs-gozlem/rls-readout-rapor.md`),
not from this repository.

Later steps move other rows (each is its own approved step): migration 1 adds the
`email_suppressions` policy (the table exists live, see §10; `tables_rls_enabled` 51 → 52),
and the `rls_force` migration moves `tables_rls_forced` from 0 to the number of tenant
tables (52 in the PR #281 text, when it merges). PostgreSQL 17 and later add a `MAINTAIN` table privilege
that the setup and verify scripts neither revoke nor count; it does not exist on the
production PostgreSQL 16.

## 8. Cutover and rollback (proposal; each live step needs approval)

Preconditions: BRA-123 backup in place and BRA-007 restore rehearsal evidence; a quiet
window; the previous `RUNTIME_DATABASE_URL` state (unset) recorded.

1. **Role (owner, once).** Run `app-role-setup.sql` as the owner. Run
   `app-role-verify.sql` **now, while the role is still `NOLOGIN`**: the §7 column "after
   the role exists" (`app_role_login=false`); if the schema `CREATE` rows are `true`,
   resolve them first (§3). Then `\password aicos_app` (founder, interactive) and
   `ALTER ROLE aicos_app LOGIN;`, and run the verify script again: the only value that
   changes is `app_role_login=true`.
2. **Disposable rehearsal (before production).** Against a throwaway PostgreSQL 16 with all
   migrations: create the role with the script, point the API integration tests
   (`F02_DATABASE_URL`, `cross-tenant.test.ts`) at the role and run them. Not done: no
   disposable server was run for this PR (no execution in this task).
3. **Switch (one window; secret and restart together).** The founder puts
   `RUNTIME_DATABASE_URL` (shape and password rules in §5) into the host `.env` and the API
   container is recreated (`compose up -d --no-deps api`, as the deploy script does for
   `api ui`) in the same window: a later deploy would pick the variable up anyway, so it is
   never set ahead of the switch. Immediately: `GET /health`, `app-role-verify.sql`, the
   `rls-readout` run (`api_db_user_matches_probe_role=false`).
4. **Watch (30 min, then daily for a week).** API log for SQLSTATE `42501`, 5xx rate,
   empty-result reports on bound endpoints, pool timeouts; own-tenant create/read/update/delete
   as two test tenants, and the cross-tenant negatives of the stage 2 runbook matrix.
   There is one API container, so there is no separate canary instance: the rollback is the canary.
5. **Stop conditions (any one):** `42501`, a 5xx increase, a missing own-tenant row,
   a pool-timeout increase, an unexpected value in §7. → rollback.

**Rollback (about two minutes, no data change):** remove (or comment) `RUNTIME_DATABASE_URL`
in the host `.env` (it must stay removed: a later deploy would switch again), recreate the
API container (it falls back to the owner URL), confirm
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
  (`docs/runbooks/backup-restore.md`, section 3, merged with #292; not in this branch's
  tree, which predates it) already says that grants are not restored; add this script there.
- **Not verified:** that `pg_hba` lets `aicos_app` connect from the docker network (the
  same rule as the owner is assumed); the real API as `aicos_app` (§8 step 2); how Prisma
  logs `42501`.
- **Order versus migration 1.** The role can be created by hand first (this document) or by
  migration 1; the read-out recommends role first (migration 1 and FORCE are pointless while
  the API is a superuser). The script is compatible with the migration either way.
- **`CONNECTION LIMIT`** for the role: decision (§5).
- **Password rotation** and where the secret lives are the founder's; the role has no
  password until step 1.
- **Not covered here:** the 17 tables without row-level security (below), the fail-closed
  key, NOT NULL on `runs.tenant_id` / `approvals.tenant_id`.

## 10. The 17 tables without row-level security

Static classification from the migrations and `schema.prisma` (no database was read). The
schema has 67 models; 51 get `ENABLE ROW LEVEL SECURITY` in the migrations; the 16 others
plus `_prisma_migrations` are the 17 of the live read-out (68 total, 51 enabled). The pgTAP
catalog test (`tests/rls/00_catalog.test.sql`, in #281, when it merges) will pin the same set of 16.

| Class | Meaning | Tables |
|---|---|---|
| **A** tenant policy | carries tenant data keyed by a tenant column | `email_suppressions` (policy in #281 migration 1, when it merges) |
| **A+B** tenant policy and system scope | tenant data that system paths also touch | `tenants` (policy `id = current_tenant_id()`; registration, login, SSO and Stripe/IAP webhook paths need system scope), `skill_reports` |
| **B** system scope only | no tenant column; only webhook paths write | `stripe_webhook_events` (raw payment event payload: the most sensitive of the 17), `iap_webhook_deliveries` |
| **C** no row-level security needed | global or system data, or no tenant data | `bench_runs`, `bench_suites`, `erasure_tombstones`, `push_token_fences`, `skill_packages`, `skill_revocations`, `_prisma_migrations` |
| **D** product decision | marketplace catalogues that tenants read across and write counters on (`installCount`, ratings, referral use); a tenant policy would break that | `company_templates`, `connectors`, `referrals`, `skill_publishers`, `skill_versions` |

Consequences: the decision for D is "catalogue is deliberately global (C)" or "read for
everyone, write for the publisher or the system (mixed policy)"; adding a policy to any of
the 15 tables breaks the exact-set catalog test and, for class B, its policy-shape rule,
so those tests change in the same PR; and each new policy is a migration that the deploy
gate rejects as a general rule (exit 68), so it needs its own reviewed delta. None of this
is needed for the role switch (§8), which changes no row-level security state.

**The 68 versus 67 difference is explained (static check):** the read-out's table count
(`ops-readonly-probe.yml`, `tables_total` and `tables_rls_enabled`) counts every ordinary
table in schema `public` and does not exclude `_prisma_migrations`, so 68 = 67 models + the
ledger, and 51 enabled + 17 without = 68 with the ledger among the 17. This also means
`email_suppressions` exists live (the Yönetim release log shows `email_suppression` was
applied in v0.2.4; that log is not in this repository, so this is reported, not verified
here), and the one migration the read-out calls "in the repository but not applied" is
therefore **not** `email_suppression`; its name was not printed and is not known here.
Whether the read-out should print table or migration names is Orchestration's decision.

Detail per table with file and line references: `scratch/2026-12-01-braavolabs-veri/bra174/rls-olmayan-17-tablo.md`.
