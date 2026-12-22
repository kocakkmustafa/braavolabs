-- Shared schema batch 5, 2026-12-22 (migrations 20261223*): behaviour as an RLS-subject role
-- with the runtime role's grants (pg_temp.q runs as rls_probe). Rolled back. What needs the
-- real pairing executor (its policies test current_user, its definers session_user) or two
-- transactions is in packages/api/src/__tests__/db/schema-batch-5.db.test.ts.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(24);
-- One data-changing statement as the runtime role; answers the number of rows.
CREATE FUNCTION pg_temp.n(tenant text, sql text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, 'legacy', 'with x as (' || sql || ' returning 1) select count(*)::text from x') $f$;
-- One statement as the owner: what the guards say without RLS in front.
CREATE FUNCTION pg_temp.o(sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN EXECUTE sql; RETURN 'ok'; EXCEPTION WHEN OTHERS THEN RETURN 'ERR:' || SQLSTATE; END $f$;

-- ---- KOD-07: artifact_drafts, artifact_reviews, review_subjects ----
SELECT is(
  (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || permissive || ':' || roles::text || ':' || qual || ':' || coalesce(with_check, '-'), E'\n' ORDER BY tablename)
     FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('artifact_drafts', 'artifact_reviews', 'review_subjects')),
  $p$artifact_drafts:tenant_rls:ALL:PERMISSIVE:{public}:((CURRENT_USER = 'aicos_pairing'::name) AND (tenant_id = current_tenant_id())):-
artifact_reviews:tenant_rls:ALL:PERMISSIVE:{public}:((CURRENT_USER = 'aicos_pairing'::name) AND (tenant_id = current_tenant_id())):-
review_subjects:tenant_rls:ALL:PERMISSIVE:{public}:((CURRENT_USER = 'aicos_pairing'::name) AND (tenant_id = current_tenant_id())):-$p$,
  'review: the three tables are open to the pairing executor only, tenant-bound');
SELECT is((SELECT count(*)::int FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity
  AND relname IN ('artifact_drafts', 'artifact_reviews', 'review_subjects')), 3, 'review: RLS is on for the three');
UPDATE runs SET tenant_id = 'rls-ta', owner_user_id = 'rls-u-a', status = 'WAITING_APPROVAL' WHERE id = 'rls-ru-a';
UPDATE runs SET tenant_id = 'rls-tb', owner_user_id = 'rls-u-b', status = 'WAITING_APPROVAL' WHERE id = 'rls-ru-b';
SET LOCAL session_replication_role = replica;
INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at, revoked_at) VALUES
  ('rls-ps-a', 'rls-ta', 'rls-u-a', 'owner', now() - interval '1 minute', now() + interval '1 hour', NULL),
  ('rls-ps-phone', 'rls-ta', 'rls-u-a', 'phone', now() - interval '1 minute', now() + interval '1 hour', NULL),
  ('rls-ps-dead', 'rls-ta', 'rls-u-a', 'owner', now() - interval '2 hours', now() - interval '1 hour', NULL),
  ('rls-ps-revoked', 'rls-ta', 'rls-u-a', 'owner', now() - interval '1 minute', now() + interval '1 hour', now()),
  ('rls-ps-b', 'rls-tb', 'rls-u-b', 'owner', now() - interval '1 minute', now() + interval '1 hour', NULL);
SET LOCAL session_replication_role = origin;
CREATE FUNCTION pg_temp.draft(rev int, txt text DEFAULT 'plan', run text DEFAULT 'rls-ru-a', sess text DEFAULT 'rls-ps-a', digest text DEFAULT NULL)
RETURNS text LANGUAGE sql AS $f$
  SELECT format('insert into artifact_drafts (tenant_id, user_id, run_id, session_id, draft_session_id, kind, revision, digest, cleared_text)
    values (''rls-ta'', ''rls-u-a'', %L, %L, ''cli'', ''PLAN'', %L, %L, %L)', run, sess, '00000000-0000-4000-8000-' || lpad(rev::text, 12, '0'),
    coalesce(digest, encode(sha256(convert_to(txt, 'UTF8')), 'hex')), txt) $f$;
SELECT is(pg_temp.n('rls-ta', pg_temp.draft(1)) LIKE 'ERR:%', true, 'draft: the runtime role cannot write one');
SELECT is(pg_temp.o(pg_temp.draft(1, 'plan', 'rls-ru-a', 'rls-ps-a', repeat('0', 64))), 'ERR:P0001', 'draft: a wrong digest is refused');
SELECT is(pg_temp.o(pg_temp.draft(1, E' \n\t ')), 'ERR:P0001', 'draft: blank text is refused');
SELECT is(pg_temp.o(pg_temp.draft(1, 'plan', 'rls-ru-b')), 'ERR:P0001', 'draft: another tenant''s run is refused');
SELECT is((SELECT string_agg(pg_temp.o(pg_temp.draft(1, 'plan', 'rls-ru-a', s)), ',') FROM unnest(ARRAY['rls-ps-phone', 'rls-ps-dead', 'rls-ps-revoked', 'rls-ps-b', 'none']) s),
  'ERR:P0001,ERR:P0001,ERR:P0001,ERR:P0001,ERR:P0001', 'draft: only a live owner session of the same person');
SELECT is(pg_temp.o(pg_temp.draft(1, 'plan ğ')), 'ok', 'draft: stored');
SELECT is(pg_temp.o(pg_temp.draft(2)), 'ERR:23505', 'draft: one live draft per run');
SELECT is(pg_temp.q('rls-ta', 'legacy', 'select count(*)::text from artifact_drafts'), '0', 'draft: the runtime role reads none');
SELECT is(pg_temp.o($q$update artifact_drafts set cleared_text = 'other'$q$), 'ERR:P0001', 'draft: the text never changes');
SELECT is(pg_temp.o($q$update artifact_drafts set aborted_at = '2020-01-01', cleared_text = NULL, kind = 'SPEC'$q$), 'ERR:P0001', 'draft: nor anything else while aborting');
SELECT is(pg_temp.o($q$update artifact_drafts set aborted_at = '2020-01-01'$q$), 'ok', 'draft: aborted');
SELECT is((SELECT (cleared_text IS NULL)::text || (aborted_at > now() - interval '1 minute')::text || (digest = encode(sha256(convert_to('plan ğ', 'UTF8')), 'hex'))::text FROM artifact_drafts),
  'truetruetrue', 'draft: aborting erases the text, keeps the digest and takes database time');
SELECT is(pg_temp.o($q$update artifact_drafts set aborted_at = NULL, cleared_text = 'plan'$q$), 'ERR:P0001', 'draft: an abort is final');
SELECT is(pg_temp.o(pg_temp.draft(1)), 'ERR:23505', 'draft: a revision is used once');
SELECT is(pg_temp.o(pg_temp.draft(2)), 'ok', 'draft: the next revision follows');
SELECT is((SELECT string_agg(has_function_privilege('rls_probe', f, 'EXECUTE')::text, ',') FROM unnest(ARRAY[
  'public.lock_artifact_review(text,text,text,text,text,text,text)', 'public.artifact_decision_audited(text,text,text)']) f),
  'false,false', 'review: nobody executes the definers without a grant');

-- ---- OTO-03: external_runs.workflow_id ----
SELECT is(pg_temp.n('rls-ta', $q$update external_runs set workflow_id = '' where id = 'rls-er-a'$q$), 'ERR:23514', 'workflow id: not empty');
SELECT is(pg_temp.n('rls-ta', $q$update external_runs set workflow_id = 'w1' where id = 'rls-er-a'$q$), '1', 'workflow id: set once');
SELECT is(pg_temp.n('rls-ta', $q$update external_runs set workflow_id = null, status = 'success' where id = 'rls-er-a'$q$), '1', 'workflow id: an answer without it is stored');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select workflow_id || ':' || status from external_runs where id = 'rls-er-a'$q$), 'w1:success', 'workflow id: and does not erase it');
SELECT is(pg_temp.n('rls-ta', $q$update external_runs set workflow_id = 'w2' where id = 'rls-er-a'$q$), 'ERR:P0001', 'workflow id: another id is refused');
SELECT is(pg_temp.n('rls-tb', $q$update external_runs set workflow_id = 'w2' where id = 'rls-er-a'$q$), '0', 'workflow id: tenant B cannot set it');
SELECT * FROM finish();
ROLLBACK;
