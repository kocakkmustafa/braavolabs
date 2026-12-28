# Row security, phase 2: closed without a tenant (BRA-112)

Today most tenant policies let a query through that has no tenant bound (`current_tenant_id() IS NULL`). Phase 2 puts a
switch in that place. Off, nothing changes. On, such a query sees and writes nothing in those tables, unless its transaction
declared system scope. Not covered, as today: `tenants` (looked up before a tenant is known; delete needs the tenant) and
the tables without row security that `tests/rls/00_catalog.test.sql` lists, `referrals` among them. The newer tables (pairing, spend, permissions and others) are always closed and stay as they are.

| Piece | Where | State |
|---|---|---|
| Policies with the switch, policy for `email_suppressions` | migration `20261224000800_rls_fail_closed_switch`, same text as `scripts/rls-fail-closed.sql` | a migration, off |
| An ordinary role as the owner of the schema | `scripts/rls-owner.sql`, both ways | a step by hand, never a migration |
| `FORCE` for those tables | `scripts/rls-force.sql`, back `scripts/rls-force-back.sql` | a step by hand, never a migration |
| Who owns what and who is held | `scripts/rls-owner-state.sql`, reads the catalog only | read-back |
| Another address for migrations | `OWNER_DATABASE_URL` in `ENV/compose.prod.yaml` | unset: the owner is `aicos` |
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
| Migrations, seed, `reapply-erasures`, operations scripts | the schema owner. No policy binds a superuser; for `aicos_owner` see "The owner's connection". `reapply-erasures` declares system scope itself |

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


To put the old policies back, replace `rls_open()` by `(current_tenant_id() IS NULL)` with the loop of `rls-fail-closed.sql`.
Turning the switch off has the same effect and is enough.

## The owner's connection

No policy binds a superuser, and the first role of a PostgreSQL server can never stop being one. So `FORCE` holds somebody only
when the schema belongs to an ordinary role: `aicos_owner`, no superuser, no `BYPASSRLS`, member of nothing.

| Connection of `aicos_owner`, database switch on | Sees and changes |
|---|---|
| no tenant, nothing declared | nothing in the tables behind the switch |
| a tenant bound | that tenant only |
| `app.system_scope=on` declared | everything, as migrations need it |

Not held by this step: the superuser itself (backups and restores stay with it), `tenants`, the tables without row security,
and the tables that are always closed, which the owner's definer functions have to write.

**Order.** Needs `RUNTIME_DATABASE_URL` on `aicos_app`, both switches of "Order" above on and quiet, and a fresh backup that was
read back. By hand, by the superuser, in a quiet minute. Each script is one transaction, waits a few seconds for a table and
changes nothing when it does not get it; then try again.

1. `rls-owner-state.sql`; keep the output.
2. `rls-owner.sql` with `-v new_owner=aicos_owner` (the whole command stands in the file).
3. `\password aicos_owner`, then `ALTER ROLE aicos_owner LOGIN;`
4. `rls-force.sql`, also with `-X -1 -v ON_ERROR_STOP=1`.
5. `OWNER_DATABASE_URL` in the host `.env`: the address of `MIGRATE_DATABASE_URL` with the new role and its password, **and with
   `&options=-c%20app.system_scope%3Don` at the end**. Without that option a data change in a migration (`UPDATE`, `DELETE`,
   `INSERT ... SELECT`) finds no rows and the migration still ends as applied; the deploy script refuses such an address. Schema changes, indexes and the validation of
   a foreign key do not depend on it.
6. Read back: `rls-owner-state.sql` names no owner but `aicos_owner`, `aicos_owner_ordinary=true`, and `tables_behind_switch`
   and `forced` are the same number (59 when this was written), `functions_with_full_view=2`. `SELECT count(*) FROM companies` as `aicos_owner` gives 0,
   and all of them with the option. `/health` is ok; one sign-in, one webhook, one schedule, one approval of a paired phone.

Back, in this order: take `OWNER_DATABASE_URL` out; `rls-force-back.sql`; `rls-owner.sql` with `-v new_owner=aicos`;
`ALTER ROLE aicos_owner NOLOGIN;`. `rls-owner-state.sql` then gives the output of step 1 again, except that the role exists, with rights that reach no row. No
row changes in either direction.

From then on:

- Hand work as the superuser that changes connectors, budgets or permissions fires definer functions of `aicos_owner`. Bind a
  tenant or `SET LOCAL app.system_scope = 'on'` first, otherwise the function finds no row and refuses. Two functions conclude
  something from a missing row instead of refusing (`retain_ledger_row`, `bump_permission_epoch`); `rls-force.sql` gives these
  two the full view, so that a retained record stays retained. A migration that replaces one of them, or adds another definer
  function of this kind, needs `rls-force.sql` again, or the same two settings in its own text.
- `ent-07-intake-inventory` and `connector-run-inventory` refuse an address with `options`: give them `INVENTORY_DATABASE_URL`, the
  same address without them. They declare system scope themselves.
- `app-role-setup.sql` refuses while the schema belongs to `aicos_owner`: hand back, run it, hand over again.
- What a superuser creates belongs to the superuser (a grants script with a function in it, a migration without
  `OWNER_DATABASE_URL`). Run `rls-owner.sql` again. After a migration that adds a table behind the switch run `rls-force.sql`
  again. Running either twice does no harm.
- A migration that creates a role or an extension that is not trusted needs the superuser: take `OWNER_DATABASE_URL` out for
  that deploy, then run both scripts again.
- Backups stay with the superuser. As `aicos_owner` `pg_dump` ends with an error and leaves half a file.
- A dump carries `FORCE`, but no owner, no grants and no database switch: after a restore everything belongs to the role that
  restored. Take `OWNER_DATABASE_URL` out, restore as the superuser with `restore-with-grants.sh`, then the database switch,
  steps 2, 3 and 5 again.

## Proof

- CI step "Row security for the owner of the schema, there and back": both scripts twice, then `rls-owner.postgres.test.ts` and
  suites of pairing, spend and runs with the new owner, then the way back, whose state must equal the one before.
- Rehearsed on PostgreSQL 16 with made-up data: later migrations applied as `aicos_owner`, the dump, a restore on a second, empty
  server and the hand-over there. Not rehearsed: a deploy with `OWNER_DATABASE_URL` on a host.
- `tests/rls/60_fail_closed.test.sql` runs both scripts on the current catalog in a transaction that is rolled back.
- CI step "Row security fail-closed": the policies are applied to the throw-away database, then
  `rls-fail-closed.postgres.test.ts` and ordinary suites of sign-in, webhooks, workers and runs work as `aicos_app` with both switches on.
