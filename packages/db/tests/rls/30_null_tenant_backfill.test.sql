-- BRA-112 · the NULL tenant_id backfill (scripts/rls-backfill-null-tenant.sql)
-- fills runs and approvals from the pipeline → company chain, is idempotent,
-- touches nothing else, and keeps the tenants isolated afterwards.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(15);

SELECT is((SELECT count(*)::int FROM runs WHERE tenant_id IS NULL AND id LIKE 'rls-ru-%'), 2, 'fixture: both runs start with NULL tenant_id');
SELECT is((SELECT count(*)::int FROM approvals WHERE tenant_id IS NULL AND id LIKE 'rls-ap-%'), 2, 'fixture: both approvals start with NULL tenant_id');
SELECT is((SELECT count(*)::int FROM runs WHERE id LIKE 'rls-%'), 2, 'fixture: the two fixture runs exist');

\ir ../../scripts/rls-backfill-null-tenant.sql

SELECT is((SELECT tenant_id FROM runs WHERE id = 'rls-ru-a'), 'rls-ta', 'run A got tenant A');
SELECT is((SELECT tenant_id FROM runs WHERE id = 'rls-ru-b'), 'rls-tb', 'run B got tenant B');
SELECT is((SELECT tenant_id FROM approvals WHERE id = 'rls-ap-a'), 'rls-ta', 'approval A got tenant A');
SELECT is((SELECT tenant_id FROM approvals WHERE id = 'rls-ap-b'), 'rls-tb', 'approval B got tenant B');
SELECT is((SELECT count(*)::int FROM runs WHERE tenant_id IS NULL AND id LIKE 'rls-%'), 0, 'no run is left with a NULL tenant_id');
SELECT is((SELECT count(*)::int FROM approvals WHERE tenant_id IS NULL AND id LIKE 'rls-%'), 0, 'no approval is left with a NULL tenant_id');

-- Idempotent: a second pass changes nothing and does not fail.
\ir ../../scripts/rls-backfill-null-tenant.sql
SELECT is((SELECT count(*)::int FROM runs WHERE tenant_id IS NOT NULL AND id LIKE 'rls-%'), 2, 'second pass: still 2 runs with a tenant');
SELECT is((SELECT tenant_id FROM runs WHERE id = 'rls-ru-a'), 'rls-ta', 'second pass: run A unchanged');

-- Nothing else moved, and isolation still holds on the backfilled rows.
SELECT is((SELECT count(*)::int FROM companies WHERE id LIKE 'rls-%'), 2, 'companies untouched');
SELECT is(pg_temp.q('rls-ta', 'closed', 'select count(*)::text from runs'), '1', 'tenant A sees exactly its run after the backfill');
SELECT is(pg_temp.q('rls-tb', 'closed', 'select count(*)::text from approvals'), '1', 'tenant B sees exactly its approval after the backfill');
SELECT is(pg_temp.q(NULL, 'closed', 'select count(*)::text from runs'), '0', 'no tenant + fail-closed still sees no run after the backfill');

SELECT * FROM finish();
ROLLBACK;
