# Row-level security, phase 2

A tenant policy admits a query that has no tenant bound only while the
fail-closed switch is off. When the switch is on, such a query sees nothing and
cannot write, unless it declares system scope. Turning it on is a separate,
approved step; until then behaviour is unchanged. The isolation guarantees are
pinned with pgTAP.

## The two migrations

`rls_phase2_fail_closed_switch` — behaviour-neutral while the switch is off:

| Piece | Effect |
|---|---|
| `rls_open()` | Replaces the hard-wired `IS NULL` escape in every tenant policy. True when `app.system_scope = 'on'`, or when no tenant is bound **and** the switch is off. |
| Switch `app.rls_fail_closed` | Not set by the migration. Absent or `off` = behaviour identical to before. `on` = a query with neither a tenant nor system scope sees nothing and cannot write. |
| `app.system_scope` | A per-transaction GUC a system-scoped path sets on its connection. Declaring it from the connection layer is a precondition for turning the switch on (tracked separately). |
| `email_suppressions` | Gets the tenant policy. |
| Role `aicos_app` | `NOLOGIN NOSUPERUSER NOBYPASSRLS` with DML grants; the operator adds `LOGIN` and a password out of band. |

`rls_force` — **not** behaviour-neutral in one case. `FORCE ROW LEVEL SECURITY`
on every tenant table makes a non-superuser table owner subject to the
policies. If the runtime connection is a superuser or BYPASSRLS it changes
nothing; if it is a non-superuser that owns the tables, a query of it with a tenant
bound is narrowed to that tenant from the moment the migration runs, switch or
not (with no tenant bound and the switch off it is still admitted, as for any
role). Check the runtime role first:

```sql
SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;
SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
   AND pg_has_role(current_user, relowner, 'USAGE');   -- owner (or member of the owner)?
```

Tables without a tenant policy are pinned by the catalog test (global catalogs,
system-only ledgers, `tenants` itself, `referrals`), so a new table has to be
classified on purpose.

## Turning the switch on and off

```sql
ALTER DATABASE <db> SET app.rls_fail_closed = 'on';     -- new connections
ALTER DATABASE <db> RESET app.rls_fail_closed;          -- rollback
```

`on`, `true` and `1` (any case) turn it on; anything else is off. Verify on a
new connection: `SELECT rls_fail_closed();`.

Both apply to **new** connections only; pooled connections keep the old value
until the pool is recycled, so restart the API after either command.

Before turning it on, every system-scoped path must declare `app.system_scope`
and every code path that queries without a tenant context must run inside the
tenant layer. Rollback of the migrations: `docs/rls-phase2-rollback.sql`.

Backups: `pg_dump` (row_security off) fails on a FORCEd table when run by a
non-superuser owner; take backups with a superuser or BYPASSRLS role.

Migrations or scripts that write as a non-superuser owner while the switch is on
(and FORCE is applied) need `SET LOCAL app.system_scope = 'on'`.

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
otherwise, and refuses a non-local host) and a superuser that can create roles.
pgTAP is fetched from a pinned, checksum-verified release and installed into
schema `tap`; every test runs in a rolled-back transaction.

- `00_catalog`: helpers exist, `aicos_app` is not superuser/BYPASSRLS, the set of
  tables without RLS is exact, every tenant- or company-referencing table is under
  RLS and FORCEd, one policy each, none keeps the bare `IS NULL` escape.
- `10_isolation`: every policy shape × tenant A / B / none / system scope ×
  legacy / fail-closed; read, update, delete and insert (WITH CHECK); truth table
  of `rls_open()`.
- `40_force_owner`: a non-superuser table owner is filtered with FORCE and
  bypasses without it; the backfill runs as that owner with the switch on; the
  switch accepts `on` / `true` / `1`.
- `30_null_tenant_backfill`: the backfill fills both tables, is idempotent, and
  isolation still holds afterwards.
