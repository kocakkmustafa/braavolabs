# Row-level security, phase 2

The tenant policies used to admit any query that had no tenant bound
(`current_tenant_id() IS NULL OR …`). Phase 2 adds a switch so the database can
refuse such queries, **without changing behaviour until the switch is turned
on**, and pins the isolation guarantees with pgTAP.

## What the migration does (`20261201000000_rls_phase2_fail_closed_switch`)

| Piece | Effect |
|---|---|
| `rls_open()` | Replaces the hard-wired `IS NULL` escape in every tenant policy. True when `app.system_scope = 'on'`, or when no tenant is bound **and** the switch is off. |
| Switch `app.rls_fail_closed` | Not set by the migration. Absent or `off` = behaviour identical to before. `on` = a query with neither a tenant nor system scope sees nothing and cannot write. |
| `app.system_scope` | Set per transaction by `lib/db.ts` for `runWithoutTenant` paths when `RLS_BIND_SYSTEM_SCOPE=true` (default `false`, so merging changes no query). Never set for an unmarked path. |
| `FORCE ROW LEVEL SECURITY` | On every table with RLS, so a non-superuser table owner is filtered too. Superusers bypass RLS by design: the runtime role must not be one. |
| `email_suppressions` | Gets the tenant policy. |
| Role `aicos_app` | `NOLOGIN NOSUPERUSER NOBYPASSRLS` with DML grants; the operator adds `LOGIN` and a password out of band. |

Tables without a tenant policy are pinned by the catalog test (global catalogs,
system-only ledgers, `tenants` itself, `referrals`), so a new table has to be
classified on purpose.

## Turning the switch on and off

```sql
ALTER DATABASE <db> SET app.rls_fail_closed = 'on';     -- new connections
ALTER DATABASE <db> RESET app.rls_fail_closed;          -- one-line rollback
```

Before turning it on, every code path that queries without a tenant context must
run inside `tenantTx` or a marked system path, and the api must run with
`RLS_BIND_SYSTEM_SCOPE=true`. Full structural rollback of the migration:
`docs/rls-phase2-rollback.sql`.

Migrations or scripts that write as a non-superuser owner while the switch is on
need `SET LOCAL app.system_scope = 'on'` (FORCE applies to the owner).

## NULL `tenant_id` on `runs` / `approvals`

`scripts/rls-backfill-null-tenant.sql` fills them from the pipeline → company
chain (runs) and from the run (approvals). Idempotent, deletes nothing, preflight
and post-check queries are in its header. It is not a Prisma migration; adding
`NOT NULL` afterwards is a separate expand-contract migration.

## Tests

```sh
RLS_TEST_DATABASE_IS_DISPOSABLE=1 packages/db/tests/rls/run.sh postgresql://user@127.0.0.1:PORT/dbname
```

Needs a throwaway Postgres with every migration applied (the script refuses
otherwise) and a role that can `CREATE SCHEMA` and `SET ROLE aicos_app`. pgTAP is
fetched from a pinned, checksum-verified release and installed into schema `tap`;
every test runs in a rolled-back transaction.

- `00_catalog`: helpers exist, `aicos_app` is not superuser/BYPASSRLS, the
  set of tables without RLS is exact, every tenant- or company-referencing table
  is under RLS and FORCEd, one policy each, none keeps the bare `IS NULL` escape.
- `10_isolation`: 25 tables covering every policy shape × tenant A / B / none /
  system scope × legacy / fail-closed; read, update, delete and insert
  (WITH CHECK); truth table of `rls_open()`.
- `30_null_tenant_backfill`: the backfill fills both tables, is idempotent, and
  isolation still holds afterwards.
