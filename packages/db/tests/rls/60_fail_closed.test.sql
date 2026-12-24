-- BRA-112 phase 2, rehearsed on the catalog as it stands: scripts/rls-fail-closed.sql and scripts/rls-force.sql run inside this
-- transaction and are rolled back with it. 'legacy' = the switch is off, 'closed' = it is on.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
-- Written with the old escape, so that the file also holds once the switch is a migration.
CREATE TEMP TABLE before_switch AS SELECT tablename, policyname, replace(qual, 'rls_open()', '(current_tenant_id() IS NULL)') AS qual,
  replace(with_check, 'rls_open()', '(current_tenant_id() IS NULL)') AS with_check FROM pg_policies WHERE schemaname = 'public' AND tablename <> 'email_suppressions';
\ir ../../scripts/rls-fail-closed.sql
\ir ../../scripts/rls-fail-closed.sql
CREATE TEMP TABLE modes(m text);
INSERT INTO modes VALUES ('legacy'), ('closed');
SELECT * FROM no_plan();

-- 1. The catalog: only the escape changed, everywhere, and nothing else opens without a tenant.
SELECT is((SELECT count(*)::int FROM pg_policies p JOIN before_switch b USING (tablename, policyname)
            WHERE p.schemaname = 'public'
              AND (replace(coalesce(p.qual, ''), 'rls_open()', '(current_tenant_id() IS NULL)') <> coalesce(b.qual, '')
                OR replace(coalesce(p.with_check, ''), 'rls_open()', '(current_tenant_id() IS NULL)') <> coalesce(b.with_check, ''))),
          0, 'every policy is its old expression with the switch in place of the escape');
SELECT is((SELECT array_agg(tablename::text || '.' || policyname) FROM pg_policies p WHERE schemaname = 'public'
             AND NOT EXISTS (SELECT 1 FROM before_switch b WHERE b.tablename = p.tablename AND b.policyname = p.policyname)),
          ARRAY['email_suppressions.tenant_rls'], 'the one new policy is that of email_suppressions');
SELECT is((SELECT count(*)::int FROM before_switch WHERE qual LIKE '%current_tenant_id() IS NULL%'),
          (SELECT count(*)::int - 1 FROM pg_policies WHERE schemaname = 'public' AND qual LIKE '%rls_open()%'),
          'every open policy got the switch');
-- Without a tenant and with the switch on, only these answer: `tenants` (looked up before a tenant is known).
SELECT is((SELECT array_agg(DISTINCT tablename::text) FROM pg_policies WHERE schemaname = 'public'
             AND cmd IN ('ALL', 'SELECT', 'UPDATE') AND coalesce(qual, '') !~ '(rls_open|current_tenant_id|app\.system_scope)'),
          ARRAY['tenants'], 'no other policy lets a query without a tenant through');

-- 2. A bound tenant: its own rows and never those of another, with the switch off and on, and also with system scope.
SELECT is(pg_temp.q('rls-ta', m, format('select count(*)::text from %I where id in (%L, %L)', tbl, a_id, b_id), sys), '1',
          format('%s: tenant A sees one of two rows (%s, system %s)', tbl, m, sys))
FROM rls_probe, modes, (VALUES (false), (true)) s(sys) ORDER BY tbl, m, sys;
SELECT is(pg_temp.q('rls-tb', m, format('select count(*)::text from %I where id = %L', tbl, a_id)), '0',
          format('%s: tenant B cannot read tenant A (%s)', tbl, m)) FROM rls_probe, modes ORDER BY tbl, m;
SELECT is(pg_temp.q('rls-ta', 'closed',
            format('with u as (update %I set id = id where id in (%L, %L) returning id) select string_agg(id::text, '','') from u', tbl, a_id, b_id)),
          a_id, format('%s: tenant A updates its own row only (closed)', tbl)) FROM rls_probe ORDER BY tbl;
SELECT is(pg_temp.q('rls-ta', 'closed',
            format('with d as (delete from %I where id = %L returning 1) select count(*)::text from d', tbl, b_id)), '0',
          format('%s: tenant A cannot delete tenant B (closed)', tbl)) FROM rls_probe ORDER BY tbl;

-- 3. No tenant: open as today with the switch off, shut with it on, open again with system scope.
SELECT is(pg_temp.q(NULL, m, format('select count(*)::text from %I where id in (%L, %L)', tbl, a_id, b_id), sys),
          CASE WHEN m = 'closed' AND NOT sys THEN '0' ELSE '2' END,
          format('%s: no tenant (%s, system %s)', tbl, m, sys))
FROM rls_probe, modes, (VALUES (false), (true)) s(sys) ORDER BY tbl, m, sys;
SELECT is(pg_temp.q(NULL, m,
  format($$with i as (insert into usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
       values (%L, 'rls-ta', %L, now(), now(), now()) returning 1) select count(*)::text from i$$, m || sys, m || sys), sys),
  CASE WHEN m = 'closed' AND NOT sys THEN 'ERR:42501' ELSE '1' END,
  format('usage_meters: insert without a tenant (%s, system %s)', m, sys))
FROM modes, (VALUES (false), (true)) s(sys);

-- 4. email_suppressions, the table that had no policy.
SELECT is(pg_temp.q('rls-ta', m, $$select string_agg(id, ',') from email_suppressions where id like 'rls-es-%'$$), 'rls-es-a',
          'email_suppressions: tenant A sees its own (' || m || ')') FROM modes;
SELECT is(pg_temp.q(NULL, 'closed', $$select count(*)::text from email_suppressions where id like 'rls-es-%'$$), '0', 'email_suppressions: shut without a tenant');

-- 5. The words that turn it on.
SELECT is((SELECT set_config('app.rls_fail_closed', w, true) IS NOT NULL AND rls_fail_closed()), w <> 'off' AND w <> '', 'switch: "' || w || '"')
FROM (VALUES ('on'), ('ON'), ('true'), ('1'), ('off'), ('')) v(w);

-- 6. FORCE, seen from an owner that is no superuser.
ALTER TABLE companies OWNER TO rls_probe;
SELECT is(pg_temp.q('rls-ta', 'legacy', $$select count(*)::text from companies where id like 'rls-co-%'$$), '2', 'before: the owner passes its own policy');
\ir ../../scripts/rls-force.sql
SELECT is(pg_temp.q('rls-ta', m, $$select count(*)::text from companies where id like 'rls-co-%'$$), '1', 'FORCE: the owner is held to its tenant (' || m || ')') FROM modes;
SELECT is(pg_temp.q(NULL, 'closed', $$select count(*)::text from companies where id like 'rls-co-%'$$), '0', 'FORCE: the owner without a tenant sees nothing (closed)');
SELECT is((SELECT count(*)::int FROM pg_class c WHERE relnamespace = 'public'::regnamespace AND relforcerowsecurity
             AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.tablename = c.relname AND p.qual LIKE '%rls_open()%')),
          0, 'FORCE stays off the tables that the owner''s functions write');

SELECT * FROM finish();
ROLLBACK;
