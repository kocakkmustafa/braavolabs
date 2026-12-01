-- Tenant isolation, table-driven over every policy shape.
-- Runs as a role that is subject to RLS (pg_temp.q in _helpers.sql) against two
-- tenants. Both switch positions are covered: 'legacy' (what runs right after the
-- migration: a query with no tenant bound still sees everything) and 'closed'
-- (after the approved flip: no tenant and no system scope sees nothing).
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(374);

-- 1. A tenant sees its own row, in both modes.
SELECT is(pg_temp.q('rls-ta', m, format('select count(*)::text from %I where id = %L', tbl, a_id)), '1',
          format('%s: tenant A sees its own row (%s)', tbl, m))
FROM rls_probe, (VALUES ('legacy'), ('closed')) mm(m) ORDER BY tbl, m;

-- 2. It never sees the other tenant's row, in both modes, in both directions.
SELECT is(pg_temp.q('rls-ta', m, format('select count(*)::text from %I where id = %L', tbl, b_id)), '0',
          format('%s: tenant A cannot read tenant B''s row (%s)', tbl, m))
FROM rls_probe, (VALUES ('legacy'), ('closed')) mm(m) ORDER BY tbl, m;

SELECT is(pg_temp.q('rls-tb', m, format('select count(*)::text from %I where id = %L', tbl, a_id)), '0',
          format('%s: tenant B cannot read tenant A''s row (%s)', tbl, m))
FROM rls_probe, (VALUES ('legacy'), ('closed')) mm(m) ORDER BY tbl, m;

-- 3. It can neither update nor delete the other tenant's row, but can update its own.
SELECT is(pg_temp.q('rls-ta', m,
            format('with u as (update %I set id = id where id = %L returning 1) select count(*)::text from u', tbl, b_id)), '0',
          format('%s: tenant A cannot update tenant B''s row (%s)', tbl, m))
FROM rls_probe, (VALUES ('legacy'), ('closed')) mm(m) ORDER BY tbl, m;

SELECT is(pg_temp.q('rls-ta', m,
            format('with d as (delete from %I where id = %L returning 1) select count(*)::text from d', tbl, b_id)), '0',
          format('%s: tenant A cannot delete tenant B''s row (%s)', tbl, m))
FROM rls_probe, (VALUES ('legacy'), ('closed')) mm(m) ORDER BY tbl, m;

SELECT is(pg_temp.q('rls-ta', 'closed',
            format('with u as (update %I set id = id where id = %L returning 1) select count(*)::text from u', tbl, a_id)), '1',
          format('%s: tenant A can update its own row (closed)', tbl))
FROM rls_probe ORDER BY tbl;

-- 4. No tenant bound: open in legacy mode, shut when fail-closed, and open again
--    only with an explicit system scope.
SELECT is(pg_temp.q(NULL, 'legacy', format('select count(*)::text from %I where id in (%L, %L)', tbl, a_id, b_id)), '2',
          format('%s: no tenant + legacy mode still sees both rows (compat)', tbl))
FROM rls_probe ORDER BY tbl;

SELECT is(pg_temp.q(NULL, 'closed', format('select count(*)::text from %I where id in (%L, %L)', tbl, a_id, b_id)), '0',
          format('%s: no tenant + fail-closed sees nothing', tbl))
FROM rls_probe ORDER BY tbl;

SELECT is(pg_temp.q(NULL, 'closed', format('select count(*)::text from %I where id in (%L, %L)', tbl, a_id, b_id), true), '2',
          format('%s: system scope + fail-closed sees both rows', tbl))
FROM rls_probe ORDER BY tbl;

-- 4c. memory_edges needs BOTH ends to be the caller's.
SELECT is(pg_temp.q('rls-ta', m, $$select count(*)::text from memory_edges where id = 'rls-me-x'$$), '0',
          'memory_edges: tenant A cannot see an edge that ends in tenant B (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);
SELECT is(pg_temp.q('rls-tb', m, $$select count(*)::text from memory_edges where id = 'rls-me-x'$$), '0',
          'memory_edges: tenant B cannot see an edge that starts in tenant A (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);

-- 5. Writes: WITH CHECK defaults to the USING expression, so a tenant cannot
--    create a row that belongs to another tenant (one case per policy shape).
SELECT is(pg_temp.q('rls-ta', m,
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-x-$$ || m || $$', 'rls-tb', 'runs', now(), now(), now()) returning 1) select count(*)::text from i$$),
  'ERR:42501', 'usage_meters: tenant A cannot insert a row for tenant B (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);

SELECT is(pg_temp.q('rls-ta', m,
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-own-$$ || m || $$', 'rls-ta', 'own-$$ || m || $$', now(), now(), now()) returning 1) select count(*)::text from i$$),
  '1', 'usage_meters: tenant A can insert its own row (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);

SELECT is(pg_temp.q('rls-ta', m,
  $$with i as (insert into agents (id, company_id, name, role, system_prompt, updated_at)
       values ('rls-ag-x-$$ || m || $$', 'rls-co-b', 'x', 'w', 'x', now()) returning 1) select count(*)::text from i$$),
  'ERR:42501', 'agents: tenant A cannot insert an agent into tenant B''s company (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);

SELECT is(pg_temp.q('rls-ta', m,
  $$with i as (insert into agents (id, company_id, name, role, system_prompt, updated_at)
       values ('rls-ag-own-$$ || m || $$', 'rls-co-a', 'x', 'w', 'x', now()) returning 1) select count(*)::text from i$$),
  '1', 'agents: tenant A can insert an agent into its own company (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);

SELECT is(pg_temp.q('rls-ta', m,
  $$with i as (insert into runs (id, pipeline_id, updated_at)
       values ('rls-ru-x-$$ || m || $$', 'rls-pl-b', now()) returning 1) select count(*)::text from i$$),
  'ERR:42501', 'runs: tenant A cannot start a run on tenant B''s pipeline (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);

SELECT is(pg_temp.q('rls-ta', m,
  $$with i as (insert into runs (id, pipeline_id, updated_at)
       values ('rls-ru-own-$$ || m || $$', 'rls-pl-a', now()) returning 1) select count(*)::text from i$$),
  '1', 'runs: tenant A can start a run on its own pipeline (' || m || ')')
FROM (VALUES ('legacy'), ('closed')) mm(m);

SELECT is(pg_temp.q(NULL, 'closed',
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-nt', 'rls-ta', 'nt', now(), now(), now()) returning 1) select count(*)::text from i$$),
  'ERR:42501', 'usage_meters: no tenant + fail-closed cannot insert');

SELECT is(pg_temp.q(NULL, 'closed',
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-sys', 'rls-ta', 'sys', now(), now(), now()) returning 1) select count(*)::text from i$$, true),
  '1', 'usage_meters: system scope + fail-closed can insert');

SELECT is(pg_temp.q(NULL, 'legacy',
  $$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values ('rls-um-legacy', 'rls-ta', 'legacy', now(), now(), now()) returning 1) select count(*)::text from i$$),
  '1', 'usage_meters: no tenant + legacy mode still inserts (compat)');

-- 6. The truth table of the switch itself.
SELECT is(pg_temp.q(NULL,     'legacy', 'select rls_open()::text'), 'true',  'rls_open: no tenant, legacy -> open');
SELECT is(pg_temp.q(NULL,     'closed', 'select rls_open()::text'), 'false', 'rls_open: no tenant, fail-closed -> shut');
SELECT is(pg_temp.q('rls-ta', 'legacy', 'select rls_open()::text'), 'false', 'rls_open: tenant bound, legacy -> shut');
SELECT is(pg_temp.q('rls-ta', 'closed', 'select rls_open()::text'), 'false', 'rls_open: tenant bound, fail-closed -> shut');
SELECT is(pg_temp.q(NULL,     'closed', 'select rls_open()::text', true), 'true', 'rls_open: system scope, fail-closed -> open');

SELECT * FROM finish();
ROLLBACK;
