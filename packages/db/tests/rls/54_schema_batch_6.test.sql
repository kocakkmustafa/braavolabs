-- Shared schema batch 6, 2026-12-24 (migrations 20261224*): behaviour as an RLS-subject role with
-- the runtime role's grants (pg_temp.q runs as rls_probe). Rolled back. The phone key has a file of
-- its own (53); what needs the real pairing executor is in the API's database tests (the signed Stop in
-- execution-grant-request, the Watch decision in watch-commit).
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT * FROM no_plan();
-- One data-changing statement as the runtime role; answers the number of rows.
CREATE FUNCTION pg_temp.n(tenant text, sql text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, 'legacy', 'with x as (' || sql || ' returning 1) select count(*)::text from x') $f$;

-- ---- BIL-01: why an assignment ended ----
UPDATE runs SET tenant_id = 'rls-ta', owner_user_id = 'rls-u-a', status = 'RUNNING' WHERE id = 'rls-ru-a';
INSERT INTO execution_assignments (id, tenant_id, user_id, run_id, step_id, attempt, session_id, revision, computer_id, connection_id, expires_at)
SELECT ('00000000-0000-4000-8000-0000000006e' || n)::uuid, 'rls-ta', 'rls-u-a', 'rls-ru-a', 'rls-rs-a', now() + n * interval '1 second',
  gen_random_uuid(), 1, gen_random_uuid(), gen_random_uuid(), now() + interval '1 hour' FROM generate_series(1, 4) n;
CREATE FUNCTION pg_temp.why() RETURNS text LANGUAGE sql AS $f$
  SELECT string_agg(ended::text || ':' || coalesce(ended_reason, '-'), ',' ORDER BY id) FROM execution_assignments WHERE run_id = 'rls-ru-a' $f$;
CREATE FUNCTION pg_temp.a(n int, change text, tenant text DEFAULT 'rls-ta') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format('update execution_assignments set %s where id = %L', change, '00000000-0000-4000-8000-0000000006e' || n)) $f$;
SELECT is(pg_temp.a(1, $q$ended_reason = 'computer'$q$), 'ERR:23514', 'reason: only an ended assignment has one');
SELECT is(pg_temp.a(1, $q$ended = true, ended_reason = 'other'$q$), 'ERR:23514', 'reason: only the six known words');
SELECT is(pg_temp.a(1, $q$ended = true, ended_reason = 'computer'$q$, 'rls-tb'), '0', 'reason: another tenant writes none');
SELECT is(pg_temp.a(1, $q$ended = true, ended_reason = 'computer'$q$), '1', 'reason: the runtime role records one');
SELECT is(pg_temp.a(2, 'ended = true'), '1', 'reason: an API that knows none still ends an assignment');
SELECT is(pg_temp.n('rls-ta', $q$update run_steps set completed_at = now() where id = 'rls-rs-a'$q$), '1', 'reason: the step changes');
SELECT is(pg_temp.why(), 'true:computer,true:-,true:step,true:step', 'reason: a changed step ends the live ones, the first reason stays');
UPDATE execution_assignments SET ended = false, ended_reason = NULL WHERE id = '00000000-0000-4000-8000-0000000006e4';
SELECT is(pg_temp.n('rls-ta', $q$update runs set status = 'FAILED' where id = 'rls-ru-a'$q$), '1', 'reason: the run changes');
SELECT is(pg_temp.why(), 'true:computer,true:-,true:step,true:run', 'reason: a changed run says so');

-- ---- EKP-01: email_suppressions had no policy ----
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select string_agg(id, ',') from email_suppressions where id like 'rls-es-%'$q$), 'rls-es-a', 'suppressions: a tenant sees its own');
SELECT is(pg_temp.n('rls-tb', $q$delete from email_suppressions where id = 'rls-es-a'$q$), '0', 'suppressions: another tenant removes none');
SELECT is(pg_temp.q(NULL, 'legacy', $q$select count(*)::text from email_suppressions where id like 'rls-es-%'$q$), '2', 'suppressions: open without a tenant while the switch is off');

SELECT * FROM finish();
ROLLBACK;
