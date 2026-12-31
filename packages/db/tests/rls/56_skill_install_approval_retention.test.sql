-- Retention of skill install approvals (migration 20261231200000): what delete_expired_skill_install_approvals() deletes, who may
-- call it, and that nothing else about the table changed. pg_temp.q runs as rls_probe, an RLS-subject role with the runtime
-- role's grants. Rolled back.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(14);

CREATE FUNCTION pg_temp.expired(n int, tenant text, actor text, ago interval) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO skill_install_approvals (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at)
  VALUES ('00000000-0000-4000-8000-00000000b' || lpad(n::text, 3, '0'), tenant, actor, repeat('d', 64), 'install', 'pdf-tools', '1.0.0', repeat('e', 64),
    clock_timestamp() - ago - interval '5 minutes', clock_timestamp() - ago) $f$;
CREATE FUNCTION pg_temp.left_rows() RETURNS text LANGUAGE sql AS $f$
  SELECT string_agg(right(id, 1), ',' ORDER BY id) FROM skill_install_approvals WHERE id LIKE '00000000-0000-4000-8000-00000000b%' $f$;
SELECT pg_temp.expired(1, 'rls-ta', 'rls-u-a', '31 days'), pg_temp.expired(2, 'rls-tb', 'rls-u-b', '31 days'),
  pg_temp.expired(3, 'rls-ta', 'rls-u-a', '29 days'), pg_temp.expired(4, 'rls-tb', 'rls-u-b', '-4 minutes'),
  pg_temp.expired(5, 'rls-ta', 'rls-u-a', '31 days'), pg_temp.expired(6, 'rls-ta', 'rls-u-a', '719 hours 58 minutes') \g /dev/null
UPDATE skill_install_approvals SET consumed_at = issued_at WHERE id = '00000000-0000-4000-8000-00000000b005';
INSERT INTO activity_log (id, tenant_id, actor, action, resource, resource_id, details) VALUES
  ('rls-log-b001', 'rls-ta', 'rls-u-a', 'skill.install.approved', 'skill', 'pdf-tools@1.0.0', '{"approvalId":"00000000-0000-4000-8000-00000000b001"}');

-- ---- the function itself ----
SELECT is((SELECT p.prosecdef::text || '|' || array_to_string(p.proconfig, ',') || '|' || pg_get_function_identity_arguments(p.oid) || '|' || p.prorettype::regtype
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'delete_expired_skill_install_approvals'),
  'true|search_path=pg_catalog||integer', 'a pinned definer without an argument');
SELECT is((SELECT string_agg(DISTINCT a.grantee::regrole::text, ',') FROM pg_proc p, aclexplode(p.proacl) a
  WHERE p.oid = 'public.delete_expired_skill_install_approvals()'::regprocedure AND a.grantee <> p.proowner AND a.grantee::regrole::text <> 'aicos_app'),
  NULL, 'nobody but the owner and the runtime role may call it');
SELECT is((SELECT (c.relowner = p.proowner)::text FROM pg_proc p, pg_class c
  WHERE p.oid = 'public.delete_expired_skill_install_approvals()'::regprocedure AND c.oid = 'public.skill_install_approvals'::regclass),
  'true', 'it belongs to the owner of the table, whom the guard lets write');
SELECT is(pg_temp.q(NULL, 'legacy', 'select delete_expired_skill_install_approvals()::text'), 'ERR:42501', 'a role without the grant is refused');
SELECT is(pg_temp.left_rows(), '1,2,3,4,5,6', 'and nothing is gone');

-- ---- a direct delete stays refused, also of an expired row ----
SELECT is(pg_temp.q('rls-ta', m, $q$with d as (delete from skill_install_approvals where id = '00000000-0000-4000-8000-00000000b001' returning 1) select count(*)::text from d$q$),
  'ERR:P0001', 'the runtime role deletes no row itself (' || m || ')') FROM (VALUES ('closed'), ('legacy')) v(m) ORDER BY m;

-- ---- the retention ----
GRANT EXECUTE ON FUNCTION delete_expired_skill_install_approvals() TO rls_probe;
SET LOCAL TimeZone = 'Europe/Berlin';
SELECT is(pg_temp.q(NULL, 'closed', 'select delete_expired_skill_install_approvals()::text', true), '3', 'the daily job deletes the three past their 30 days, of both tenants');
SELECT is(pg_temp.left_rows(), '3,4,6', '29 days, two minutes before the 30 days and an open one are kept; spent or not makes no difference');
SELECT is(pg_temp.q(NULL, 'legacy', 'select delete_expired_skill_install_approvals()::text'), '0', 'a second call finds nothing');
SELECT is((SELECT count(*)::int FROM activity_log WHERE id = 'rls-log-b001'), 1, 'the audit entry stays');

-- ---- one batch ----
INSERT INTO skill_install_approvals (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at)
SELECT gen_random_uuid()::text, 'rls-ta', 'rls-u-a', repeat('d', 64), 'install', 'pdf-tools', '1.0.0', repeat('e', 64),
  now() - interval '40 days', now() - interval '40 days' + interval '1 minute' FROM generate_series(1, 1001);
SELECT is(delete_expired_skill_install_approvals(), 1000, 'one call deletes at most 1000');
SELECT is(delete_expired_skill_install_approvals(), 1, 'the next one the rest');
SELECT is(pg_temp.left_rows(), '3,4,6', 'and still none of the younger ones');

SELECT * FROM finish();
ROLLBACK;
