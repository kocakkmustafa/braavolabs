-- The yes of an account to crash reports (migration 20261231100000_crash_report_consents) as an RLS-subject role with the
-- runtime role's grants (pg_temp.q runs as rls_probe). Rolled back.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT * FROM no_plan();
-- One data-changing statement as the runtime role; answers the number of rows.
CREATE FUNCTION pg_temp.n(tenant text, sql text, mode text DEFAULT 'legacy') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, mode, 'with x as (' || sql || ' returning 1) select count(*)::text from x') $f$;
CREATE TEMP TABLE modes(m text);
INSERT INTO modes VALUES ('legacy'), ('closed');

SELECT is((SELECT count(*)::int FROM crash_report_consents), 0, 'an account starts with no');
INSERT INTO crash_report_consents (user_id, tenant_id) VALUES ('rls-u-a', 'rls-ta'), ('rls-u-b', 'rls-tb');

SELECT is(pg_temp.q('rls-ta', m, 'select string_agg(user_id, '','') from crash_report_consents'), 'rls-u-a', 'a tenant sees its own only (' || m || ')')
  FROM modes ORDER BY m;
SELECT is(pg_temp.q(NULL, m, 'select count(*)::text from crash_report_consents'), CASE m WHEN 'closed' THEN '0' ELSE '2' END, 'without a tenant (' || m || ')')
  FROM modes ORDER BY m;

SELECT is(pg_temp.n('rls-tb', $q$delete from crash_report_consents where user_id = 'rls-u-a'$q$, m), '0', 'another tenant takes no yes back (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update crash_report_consents set tenant_id = 'rls-tb'$q$, m), 'ERR:42501', 'a row cannot be handed to another tenant (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$delete from crash_report_consents where user_id = 'rls-u-a'$q$), '1', 'the runtime role takes the own yes back');
SELECT is(pg_temp.n('rls-tb', $q$insert into crash_report_consents (user_id, tenant_id) values ('rls-u-a', 'rls-ta')$q$, m), 'ERR:42501',
  'another tenant gives no yes for somebody else (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$insert into crash_report_consents (user_id, tenant_id) values ('rls-u-a', 'rls-ta')$q$), '1', 'and stores a new one');

DELETE FROM users WHERE id = 'rls-u-a';
SELECT is((SELECT string_agg(user_id, ',') FROM crash_report_consents), 'rls-u-b', 'a removed person takes it along');

SELECT * FROM finish();
ROLLBACK;
