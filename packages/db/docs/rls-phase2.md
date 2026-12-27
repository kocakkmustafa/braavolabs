# Row security, phase 2: closed without a tenant (BRA-112)

Today most tenant policies let a query through that has no tenant bound (`current_tenant_id() IS NULL`). Phase 2 puts a
switch in that place. Off, nothing changes. On, such a query sees and writes nothing in those tables, unless its transaction
declared system scope. Not covered, as today: `tenants` (looked up before a tenant is known; delete needs the tenant) and
the tables without row security that `tests/rls/00_catalog.test.sql` lists, `referrals` among them. The newer tables (pairing, spend, permissions and others) are always closed and stay as they are.

| Piece | Where | State |
|---|---|---|
| Policies with the switch, policy for `email_suppressions` | migration `20261224000800_rls_fail_closed_switch`, same text as `scripts/rls-fail-closed.sql` | a migration, off |
| `FORCE` for those tables | `scripts/rls-force.sql` | not a migration yet, a separate and later step |
| System scope for `runWithoutTenant` | `packages/api/src/lib/db.ts`, `RLS_BIND_SYSTEM_SCOPE` | on main, off |
| Check of the pair of switches | `packages/api/src/lib/rls-switches.ts`, in `/health`, `/ready` and the worker | on |

`rls_open()` is true when no tenant is bound and either the switch is off or `app.system_scope` is `on`. A bound tenant
always wins; system scope never widens it.

## What reaches the database without a tenant

| Path | How it passes a closed database |
|---|---|
| Sign-in, OAuth, webhooks, billing notices, workers, sweeps, cron | `runWithoutTenant`: the client and `tenantTx` declare system scope |
| A path that declared nothing | refused before the query (`TENANT_CONTEXT_FAIL_CLOSED`) |
| Raw SQL | only inside `tenantTx`; every use stands with its reason in `scripts/raw-query-allowlist.json` |
| `/health` | asks for a setting, reads no table |
| Skill registry transactions | tables without a tenant, no policy |
| Pairing and MCP issuer clients | own roles, bind the tenant themselves, tables that are always closed |
| `ent-07-intake-inventory` | declares system scope for its read-only session |
| Migrations, seed, `reapply-erasures`, operations scripts | the schema owner. Today a superuser, which no policy binds. An ordinary owner needs `SET LOCAL app.system_scope = 'on'` once `FORCE` is applied |

## Order

1. The migration. Look first at `SELECT count(*) FROM pg_policies WHERE qual LIKE '%IS NULL%'`.
2. `RLS_BIND_SYSTEM_SCOPE=true` on api and worker. Needs nothing from step 1.
3. `ALTER DATABASE <db> SET app.rls_fail_closed = 'on';` by the owner, then restart api and worker: only new connections see it.
4. Read back as the runtime role: `SELECT rls_fail_closed(), rls_open();` gives true, false. `/health` is ok. Sign in, let
   one webhook and one schedule run.

Back: `ALTER DATABASE <db> RESET app.rls_fail_closed;` and restart. No data changes in any step. Turn the database off
before the API: the other way round sign-in and all workers see no rows. `/health` and `/ready` fail in that state.

The switch belongs to the database, not to its content: a dump does not carry it. After every restore run step 3 and 4
again, otherwise the restored database is open and nothing reports it.

A worker of its own does not start in that state (exit 1, the log names both switches). If the database is closed
under a running worker, a job whose row it cannot see fails and is reported instead of ending as done: a run is tried once
more after 30 seconds, a fire of a schedule is lost. Connections from before the setting stay open, so restart at once. An
API that starts in that state leaves the schedules in Redis alone. A run that was going on after a yes can stay RUNNING:
stop it by hand. Compose gives api and worker the same variable; change both together.

`FORCE` is of use only once the owner is no superuser. Before that step: backups need a role with `BYPASSRLS`, and the
owner's `SECURITY DEFINER` functions must have been tested with that owner. That test does not exist yet.
Back: the loop of `rls-force.sql` with `NO FORCE`.

To put the old policies back, replace `rls_open()` by `(current_tenant_id() IS NULL)` with the loop of `rls-fail-closed.sql`.
Turning the switch off has the same effect and is enough.

## Proof

- `tests/rls/60_fail_closed.test.sql` runs both scripts on the current catalog in a transaction that is rolled back.
- CI step "Row security fail-closed": the policies are applied to the throw-away database, then
  `rls-fail-closed.postgres.test.ts` and ordinary suites of sign-in, webhooks, workers and runs work as `aicos_app` with both switches on.
