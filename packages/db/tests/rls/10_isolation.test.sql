-- Tenant isolation as it stands today, table-driven over every policy shape.
-- Runs as a role that is subject to RLS (pg_temp.q in _helpers.sql) against two
-- tenants. It pins the current behaviour: a bound tenant is confined to its own
-- rows, and a query with no tenant bound still sees everything (the escape the
-- API relies on for explicitly system-scoped paths).
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(178);

-- 1. A tenant sees its own row.
SELECT is(pg_temp.q('rls-ta', 'legacy', format('select count(*)::text from %I where id = %L', tbl, a_id)), '1',
          format('%s: tenant A sees its own row', tbl))
FROM rls_probe ORDER BY tbl;

-- 2. It never sees the other tenant's row, in both directions.
SELECT is(pg_temp.q('rls-ta', 'legacy', format('select count(*)::text from %I where id = %L', tbl, b_id)), '0',
          format('%s: tenant A cannot read tenant B''s row', tbl))
FROM rls_probe ORDER BY tbl;

SELECT is(pg_temp.q('rls-tb', 'legacy', format('select count(*)::text from %I where id = %L', tbl, a_id)), '0',
          format('%s: tenant B cannot read tenant A''s row', tbl))
FROM rls_probe ORDER BY tbl;

-- 3. It can neither update nor delete the other tenant's row.
SELECT is(pg_temp.q('rls-ta', 'legacy',
            format('with u as (update %I set id = id where id = %L returning 1) select count(*)::text from u', tbl, b_id)), '0',
          format('%s: tenant A cannot update tenant B''s row', tbl))
FROM rls_probe ORDER BY tbl;

SELECT is(pg_temp.q('rls-ta', 'legacy',
            format('with d as (delete from %I where id = %L returning 1) select count(*)::text from d', tbl, b_id)), '0',
          format('%s: tenant A cannot delete tenant B''s row', tbl))
FROM rls_probe ORDER BY tbl;

-- 4. No tenant bound: today this sees every row (explicit system paths rely on it).
SELECT is(pg_temp.q(NULL, 'legacy', format('select count(*)::text from %I where id in (%L, %L)', tbl, a_id, b_id)), '2',
          format('%s: no tenant bound still sees both rows (current behaviour)', tbl))
FROM rls_probe ORDER BY tbl;

-- 4b. A tenant can update its own row (so the "cannot update" zeros above are
--     the policy at work, not a statement that never matches anything).
SELECT is(pg_temp.q('rls-ta', 'legacy',
            format('with u as (update %I set id = id where id = %L returning 1) select count(*)::text from u', tbl, a_id)), '1',
          format('%s: tenant A can update its own row', tbl))
FROM rls_probe ORDER BY tbl;

-- 4c. memory_edges needs BOTH ends to be the caller's: an edge from tenant A's
--     item to tenant B's item is invisible to both, and visible with no tenant.
SELECT is(pg_temp.q('rls-ta', 'legacy', $$select count(*)::text from memory_edges where id = 'rls-me-x'$$), '0',
          'memory_edges: tenant A cannot see an edge that ends in tenant B');
SELECT is(pg_temp.q('rls-tb', 'legacy', $$select count(*)::text from memory_edges where id = 'rls-me-x'$$), '0',
          'memory_edges: tenant B cannot see an edge that starts in tenant A');
SELECT is(pg_temp.q(NULL, 'legacy', $$select count(*)::text from memory_edges where id = 'rls-me-x'$$), '1',
          'memory_edges: no tenant bound still sees the cross edge (current behaviour)');

-- 5. Writes: WITH CHECK defaults to the USING expression, so a tenant cannot
--    create a row that belongs to another tenant (one case per policy shape).
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-x', 'rls-tb', 'runs', now(), now(), now()) returning 1) select count(*)::text from i$$),
  'ERR:42501', 'usage_meters: tenant A cannot insert a row for tenant B');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-own', 'rls-ta', 'own', now(), now(), now()) returning 1) select count(*)::text from i$$),
  '1', 'usage_meters: tenant A can insert its own row');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $$with i as (insert into agents (id, company_id, name, role, system_prompt, updated_at)
       values ('rls-ag-x', 'rls-co-b', 'x', 'w', 'x', now()) returning 1) select count(*)::text from i$$),
  'ERR:42501', 'agents: tenant A cannot insert an agent into tenant B''s company');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $$with i as (insert into runs (id, pipeline_id, updated_at)
       values ('rls-ru-x', 'rls-pl-b', now()) returning 1) select count(*)::text from i$$),
  'ERR:42501', 'runs: tenant A cannot start a run on tenant B''s pipeline');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $$with i as (insert into agents (id, company_id, name, role, system_prompt, updated_at)
       values ('rls-ag-own', 'rls-co-a', 'x', 'w', 'x', now()) returning 1) select count(*)::text from i$$),
  '1', 'agents: tenant A can insert an agent into its own company');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $$with i as (insert into runs (id, pipeline_id, updated_at)
       values ('rls-ru-own', 'rls-pl-a', now()) returning 1) select count(*)::text from i$$),
  '1', 'runs: tenant A can start a run on its own pipeline');

SELECT is(pg_temp.q(NULL, 'legacy',
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-legacy', 'rls-ta', 'legacy', now(), now(), now()) returning 1) select count(*)::text from i$$),
  '1', 'usage_meters: no tenant bound still inserts (current behaviour)');

SELECT * FROM finish();
ROLLBACK;
