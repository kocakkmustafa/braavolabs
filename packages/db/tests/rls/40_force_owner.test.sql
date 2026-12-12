-- FORCE ROW LEVEL SECURITY, seen from a NON-superuser table owner (the case the
-- plain owner/superuser connection of the other tests cannot show).
-- The probe role is made the owner of the tables below inside the test
-- transaction (rolled back). The backfill script is then run AS that owner with
-- the fail-closed switch on, which is how a non-superuser migrating role would
-- run it.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(14);

ALTER TABLE runs OWNER TO rls_probe;
ALTER TABLE approvals OWNER TO rls_probe;
ALTER TABLE pipelines OWNER TO rls_probe;
ALTER TABLE companies OWNER TO rls_probe;

-- With FORCE (the migrated state) the owner is filtered like anyone else.
SELECT is(pg_temp.q('rls-ta', 'closed', $$select count(*)::text from companies where id like 'rls-co-%'$$), '1',
          'FORCE: an owner with tenant A bound sees only tenant A (closed)');
SELECT is(pg_temp.q('rls-ta', 'legacy', $$select count(*)::text from companies where id like 'rls-co-%'$$), '1',
          'FORCE: an owner with tenant A bound sees only tenant A (switch off)');
SELECT is(pg_temp.q(NULL, 'closed', $$select count(*)::text from companies where id like 'rls-co-%'$$), '0',
          'FORCE: an owner with no tenant sees nothing (closed)');
SELECT is(pg_temp.q(NULL, 'legacy', $$select count(*)::text from companies where id like 'rls-co-%'$$), '2',
          'FORCE: an owner with no tenant is still admitted while the switch is off (compat)');
SELECT is(pg_temp.q('rls-ta', 'closed', $$with u as (update companies set name = name where id = 'rls-co-b' returning 1) select count(*)::text from u$$), '0',
          'FORCE: an owner with tenant A bound cannot update tenant B''s row');

-- Without FORCE the owner bypasses the policy; that is what the migration changes.
ALTER TABLE companies NO FORCE ROW LEVEL SECURITY;
SELECT is(pg_temp.q('rls-ta', 'closed', $$select count(*)::text from companies where id like 'rls-co-%'$$), '2',
          'NO FORCE: the owner bypasses the policy (this is why the FORCE migration is a deliberate step)');
ALTER TABLE companies FORCE ROW LEVEL SECURITY;

-- The backfill, run as the non-superuser owner with the switch on.
SET LOCAL ROLE rls_probe;
SET LOCAL app.rls_fail_closed = 'on';
\ir ../../scripts/rls-backfill-null-tenant.sql
RESET ROLE;
SET LOCAL app.system_scope = 'off';
SET LOCAL app.rls_fail_closed = 'off';

SELECT is((SELECT tenant_id FROM runs WHERE id = 'rls-ru-a'), 'rls-ta', 'owner backfill: run A got tenant A');
SELECT is((SELECT tenant_id FROM runs WHERE id = 'rls-ru-b'), 'rls-tb', 'owner backfill: run B got tenant B');
SELECT is((SELECT tenant_id FROM approvals WHERE id = 'rls-ap-a'), 'rls-ta', 'owner backfill: approval A got tenant A');
SELECT is((SELECT tenant_id FROM approvals WHERE id = 'rls-ap-b'), 'rls-tb', 'owner backfill: approval B got tenant B');

-- The switch accepts on / true / 1 in any case; anything else is off.
SELECT is((SELECT set_config('app.rls_fail_closed', 'ON', true) IS NOT NULL AND rls_fail_closed()), true, 'switch: ON turns it on');
SELECT is((SELECT set_config('app.rls_fail_closed', 'true', true) IS NOT NULL AND rls_fail_closed()), true, 'switch: true turns it on');
SELECT is((SELECT set_config('app.rls_fail_closed', '1', true) IS NOT NULL AND rls_fail_closed()), true, 'switch: 1 turns it on');
SELECT is((SELECT set_config('app.rls_fail_closed', 'off', true) IS NOT NULL AND rls_fail_closed()), false, 'switch: off is off');

SELECT * FROM finish();
ROLLBACK;
