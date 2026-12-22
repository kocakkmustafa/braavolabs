-- Shared schema batch 5, 2026-12-22 (migrations 20261223*): behaviour as an RLS-subject role
-- with the runtime role's grants (pg_temp.q runs as rls_probe). Rolled back. What needs the
-- real pairing executor (its policies test current_user, its definers session_user) or two
-- transactions is in packages/api/src/__tests__/db/schema-batch-5.db.test.ts.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(172);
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
SELECT is(pg_temp.n('rls-ta', pg_temp.draft(1)), 'ERR:P0001', 'draft: the runtime role cannot write one');
ALTER TABLE artifact_drafts DISABLE TRIGGER guard_artifact_draft;
SELECT is(pg_temp.n('rls-ta', pg_temp.draft(1)), 'ERR:42501', 'draft: the policy alone refuses it too');
ALTER TABLE artifact_drafts ENABLE TRIGGER guard_artifact_draft;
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
CREATE FUNCTION pg_temp.review(run text, usr text DEFAULT 'rls-u-a', closed text DEFAULT 'NULL, NULL, NULL, NULL') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.o(format($q$insert into artifact_reviews (id, run_id, tenant_id, user_id, refs, revision, action_hash, nonce, expires_at, reviewed_at, closed_at, decision, receipt_ref)
    values ('rls-av', %L, 'rls-ta', %L, '{}', gen_random_uuid()::text, 'v1:' || repeat('a', 64), repeat('b', 64), now() + interval '1 hour', %s)$q$, run, usr, closed)) $f$;
SELECT is((SELECT string_agg(pg_temp.review('rls-ru-a', 'rls-u-a', c), ',') FROM unnest(ARRAY['now(), now(), ''APPROVED'', ''r''', 'NULL, now(), ''INVALIDATED'', NULL']) c),
  'ERR:P0001,ERR:P0001', 'review: never starts decided or closed');
SELECT is(pg_temp.review('rls-ru-b', 'rls-u-b') || ',' || pg_temp.review('rls-ru-a', 'rls-u-b') || ',' || pg_temp.review('none'),
  'ERR:P0001,ERR:P0001,ERR:P0001', 'review: another tenant''s run, another person''s and an unknown one get the same answer');
SELECT is(pg_temp.review('rls-ru-a'), 'ok', 'review: an open one on the person''s own run');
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
-- ---- Fixtures of the second part ----
INSERT INTO users (id, tenant_id, email, role, updated_at) VALUES
  ('rls-u-a2', 'rls-ta', 'rls-a2@example.invalid', 'OWNER', now()), ('rls-u-a3', 'rls-ta', 'rls-a3@example.invalid', 'ADMIN', now()),
  ('rls-u-b2', 'rls-tb', 'rls-b2@example.invalid', 'OWNER', now());
INSERT INTO executor_credentials (computer_id, tenant_id, user_id, key_id, public_key) VALUES
  ('00000000-0000-4000-8000-0000000000c1', 'rls-ta', 'rls-u-a', 'k1', '04' || repeat('a', 128)),
  ('00000000-0000-4000-8000-0000000000c2', 'rls-ta', 'rls-u-a', 'k2', '04' || repeat('b', 128)),
  ('00000000-0000-4000-8000-0000000000c3', 'rls-tb', 'rls-u-b', 'k3', '04' || repeat('c', 128)),
  ('00000000-0000-4000-8000-0000000000c4', 'rls-ta', 'rls-u-a2', 'k4', '04' || repeat('d', 128)),
  ('00000000-0000-4000-8000-0000000000c5', 'rls-ta', 'rls-u-a', 'k5', '04' || repeat('e', 128));
UPDATE executor_credentials SET revoked_at = now() WHERE computer_id = '00000000-0000-4000-8000-0000000000c5';
SET LOCAL session_replication_role = replica;
INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash, device_id, key_id,
  authorized_at, valid_until, enrolled_at, delegation_id, revoked_at) VALUES
  ('04' || repeat('3', 128), 'rls-ta', 'rls-u-a', 'rls-ps-a', 'rls-ps-phone', repeat('2', 64), 'phone:a', 'key:a',
    now() - interval '1 minute', now(), now() - interval '1 minute', repeat('1', 64), NULL),
  ('04' || repeat('4', 128), 'rls-ta', 'rls-u-a', 'rls-ps-a', 'rls-ps-phone', repeat('5', 64), 'phone:b', 'key:b',
    now() - interval '1 minute', now(), now() - interval '1 minute', repeat('6', 64), now());
SET LOCAL session_replication_role = origin;

-- ---- EKP-03 c: whose own key pays for a run ----
SELECT is(pg_temp.n('rls-ta', $q$insert into runs (id, pipeline_id, tenant_id, updated_at) values ('rls-ru-old', 'rls-pl-a', 'rls-ta', now())$q$), '1', 'payer: a run without the new fields starts as before');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select num_nulls(owner_consent_user_id, owner_consent_plan_hash, member_payer_user_id, member_payer_provider, target_computer_id)::text from runs where id = 'rls-ru-old'$q$), '5', 'payer: and all five stay empty');
SELECT is(pg_temp.n('rls-ta', $q$update runs set owner_consent_user_id = 'rls-u-a' where id = 'rls-ru-a'$q$), 'ERR:23514', 'payer: consent names the plan');
SELECT is(pg_temp.n('rls-ta', $q$update runs set owner_consent_user_id = 'rls-u-a', owner_consent_plan_hash = 'x' where id = 'rls-ru-a'$q$), 'ERR:23514', 'payer: as a SHA-256');
SELECT is(pg_temp.n('rls-ta', $q$update runs set member_payer_user_id = 'rls-u-a', member_payer_provider = 'GROQ' where id = 'rls-ru-a'$q$), 'ERR:P0001', 'payer: none without the consent');
SELECT is(pg_temp.n('rls-ta', $q$insert into runs (id, pipeline_id, tenant_id, updated_at, owner_user_id, owner_consent_user_id, owner_consent_plan_hash, member_payer_user_id, member_payer_provider)
  values ('rls-ru-x', 'rls-pl-a', 'rls-ta', now(), 'rls-u-a', 'rls-u-a', repeat('a', 64), 'rls-u-a', 'GROQ')$q$), 'ERR:P0001', 'payer: a run never starts with one');
SELECT is(pg_temp.n('rls-ta', $q$update runs set owner_consent_user_id = 'rls-u-a2', owner_consent_plan_hash = repeat('a', 64) where id = 'rls-ru-a'$q$), '1', 'payer: another person consents');
SELECT is(pg_temp.n('rls-ta', $q$update runs set member_payer_user_id = 'rls-u-a', member_payer_provider = 'GROQ' where id = 'rls-ru-a'$q$), 'ERR:P0001', 'payer: which does not bind the owner');
SELECT is(pg_temp.n('rls-ta', $q$update runs set member_payer_user_id = 'rls-u-a2', member_payer_provider = 'GROQ' where id = 'rls-ru-a'$q$), 'ERR:P0001', 'payer: nor makes that person pay for a run of someone else');
SELECT is(pg_temp.n('rls-ta', $q$update runs set owner_consent_user_id = 'rls-u-a' where id = 'rls-ru-a'$q$), '1', 'payer: the owner consents');
SELECT is(pg_temp.n('rls-ta', $q$update runs set member_payer_user_id = 'rls-u-a' where id = 'rls-ru-a'$q$), 'ERR:23514', 'payer: the provider is named with the person');
SELECT is(pg_temp.n('rls-tb', $q$update runs set member_payer_user_id = 'rls-u-a', member_payer_provider = 'GROQ' where id = 'rls-ru-a'$q$), '0', 'payer: tenant B cannot set it');
SELECT is(pg_temp.n('rls-ta', $q$update runs set member_payer_user_id = 'rls-u-a', member_payer_provider = 'GROQ' where id = 'rls-ru-a' and member_payer_user_id is null$q$), '1', 'payer: fixed by the first send');
SELECT is(pg_temp.n('rls-ta', $q$update runs set member_payer_user_id = null, member_payer_provider = null where id = 'rls-ru-a'$q$), 'ERR:P0001', 'payer: never taken back');
SELECT is(pg_temp.n('rls-ta', $q$update runs set member_payer_provider = 'OPENAI' where id = 'rls-ru-a'$q$), 'ERR:P0001', 'payer: nor moved to another provider');
SELECT is(pg_temp.n('rls-ta', $q$update runs set status = 'RUNNING', member_payer_user_id = 'rls-u-a' where id = 'rls-ru-a'$q$), '1', 'payer: every other change of the run goes on');

INSERT INTO runs (id, pipeline_id, tenant_id, updated_at) VALUES ('rls-ru-p', 'rls-pl-a', 'rls-ta', now());
SELECT is(pg_temp.n('rls-ta', $q$update runs set owner_user_id = 'rls-u-b', owner_consent_user_id = 'rls-u-b', owner_consent_plan_hash = repeat('a', 64),
  member_payer_user_id = 'rls-u-b', member_payer_provider = 'GROQ' where id = 'rls-ru-p'$q$), 'ERR:P0001', 'payer: another tenant''s person never pays');

-- ---- KOD-02: the computer asked for ----
CREATE FUNCTION pg_temp.run_on(id text, computer text, owner text DEFAULT 'rls-u-a') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n('rls-ta', format($q$insert into runs (id, pipeline_id, tenant_id, updated_at, owner_user_id, target_computer_id) values (%L, 'rls-pl-a', 'rls-ta', now(), %L, %L)$q$,
    id, owner, '00000000-0000-4000-8000-0000000000' || computer)) $f$;
SELECT is((SELECT string_agg(pg_temp.run_on('rls-ru-x', c), ',') FROM unnest(ARRAY['c3', 'c4', 'c5', 'c9']) c), 'ERR:P0001,ERR:P0001,ERR:P0001,ERR:P0001',
  'target: not another tenant''s, another person''s, a revoked or an unknown computer');
SELECT is(pg_temp.run_on('rls-ru-x', 'c1', NULL), 'ERR:P0001', 'target: a run without an owner has none');
SELECT is(pg_temp.run_on('rls-ru-t', 'c1'), '1', 'target: the owner''s own live computer');
SELECT is(pg_temp.n('rls-ta', $q$update runs set target_computer_id = '00000000-0000-4000-8000-0000000000c2' where id = 'rls-ru-t'$q$), 'ERR:P0001', 'target: never moved');
SELECT is(pg_temp.n('rls-ta', $q$update runs set target_computer_id = null where id = 'rls-ru-t'$q$), 'ERR:P0001', 'target: nor dropped');
SELECT is(pg_temp.n('rls-ta', $q$update runs set target_computer_id = '00000000-0000-4000-8000-0000000000c1' where id = 'rls-ru-old'$q$), 'ERR:P0001', 'target: nor added later');
INSERT INTO run_steps (id, run_id, step_index, name, reasoning) VALUES ('rls-rs-t', 'rls-ru-t', 0, 'step', 'x'), ('rls-rs-o', 'rls-ru-old', 0, 'step', 'x');
CREATE FUNCTION pg_temp.assign(n text, run text, step text, computer text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE r text;
BEGIN
  r := pg_temp.o(format($q$insert into execution_assignments (id, tenant_id, user_id, run_id, step_id, attempt, session_id, revision, computer_id, connection_id, expires_at)
    values (%L, 'rls-ta', 'rls-u-a', %L, %L, now(), gen_random_uuid(), 1, %L, gen_random_uuid(), now() + interval '1 hour')$q$,
    '00000000-0000-4000-8000-0000000000' || n, run, step, '00000000-0000-4000-8000-0000000000' || computer));
  RETURN r || ':' || (SELECT count(*) FROM execution_assignments WHERE run_id = run);
END $f$;
SELECT is(pg_temp.assign('e1', 'rls-ru-t', 'rls-rs-t', 'c2'), 'ok:0', 'assignment: another computer gets no row, and no error');
SELECT is(pg_temp.assign('e1', 'rls-ru-t', 'rls-rs-t', 'c1'), 'ok:1', 'assignment: the computer asked for does');
SELECT is(pg_temp.o($q$update execution_assignments set computer_id = '00000000-0000-4000-8000-0000000000c2' where run_id = 'rls-ru-t'$q$), 'ERR:P0001', 'assignment: and is not handed on');
SELECT is(pg_temp.assign('e2', 'rls-ru-old', 'rls-rs-t', 'c2'), 'ok:0', 'assignment: its step is not taken under a run without a target');
SELECT is(pg_temp.o($q$update execution_assignments set step_id = 'rls-rs-o' where run_id = 'rls-ru-t'$q$), 'ERR:P0001', 'assignment: nor moved to a step of another run');
SELECT is(pg_temp.assign('e2', 'rls-ru-old', 'rls-rs-o', 'c2'), 'ok:1', 'assignment: a run without a target goes to any computer, as before');

-- ---- KOD-02 and EK1-06: name and app of a computer ----
SELECT is((SELECT string_agg(pg_temp.n('rls-ta', format($q$update executor_credentials set name = %L where key_id = 'k1'$q$, v)), ',') FROM unnest(ARRAY['', ' Mac', repeat('n', 65), E'Mac\x07', 'Mac ğ']) v),
  'ERR:23514,ERR:23514,ERR:23514,ERR:23514,1', 'computer: a clean name of at most 64 characters');
SELECT is(pg_temp.n('rls-tb', $q$update executor_credentials set name = 'x' where key_id = 'k1'$q$), '0', 'computer: tenant B cannot name it');
SELECT is(pg_temp.n('rls-ta', $q$update executor_credentials set app = 'cli' where key_id = 'k1'$q$), 'ERR:P0001', 'computer: the app is not added after enrollment');
SELECT is(pg_temp.o($q$insert into executor_credentials (computer_id, tenant_id, user_id, key_id, public_key, app) values (gen_random_uuid(), 'rls-ta', 'rls-u-a', 'k6', '04' || repeat('f', 128), 'phone')$q$), 'ERR:23514', 'computer: desktop or CLI only');

-- ---- EK1-06: caller_model_grants ----
CREATE FUNCTION pg_temp.caller(app text, tenant text DEFAULT 'rls-ta', usr text DEFAULT 'rls-u-a', by_ text DEFAULT 'rls-u-a2', voice text DEFAULT NULL) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format($q$insert into caller_model_grants (tenant_id, user_id, application_id, operation, provider, model, voice, granted_by, granted_at)
    values ('rls-ta', %L, %L, 'chat', 'GROQ', 'm', %L, %L, '2020-01-01')$q$, usr, app, voice, by_)) $f$;
SELECT is(pg_temp.caller('device:phone:a'), '1', 'caller: the live phone of the person');
SELECT is(pg_temp.caller('executor:00000000-0000-4000-8000-0000000000c1'), '1', 'caller: the live computer of the person');
SELECT is(pg_temp.caller('device:phone:a'), 'ERR:23505', 'caller: one live grant, also without a voice');
SELECT is(pg_temp.caller('device:phone:a', 'rls-ta', 'rls-u-a', 'rls-u-a2', 'v'), '1', 'caller: a voice is its own target');
SELECT is((SELECT string_agg(pg_temp.caller(a), ',') FROM unnest(ARRAY['device:phone:b', 'device:none', 'executor:00000000-0000-4000-8000-0000000000c5',
  'executor:00000000-0000-4000-8000-0000000000c4', 'executor:00000000-0000-4000-8000-0000000000c3']) a),
  'ERR:P0001,ERR:P0001,ERR:P0001,ERR:P0001,ERR:P0001', 'caller: not a revoked, unknown or foreign installation');
SELECT is(pg_temp.caller('browser:x'), 'ERR:P0001', 'caller: no other kind of installation');
SELECT is(pg_temp.caller('device:phone:a', 'rls-ta', 'rls-u-b'), 'ERR:P0001', 'caller: not for a person of another tenant');
SELECT is(pg_temp.caller('device:phone:a', 'rls-ta', 'rls-u-a', 'rls-u-b'), 'ERR:P0001', 'caller: nor given by one');
SELECT is(pg_temp.caller('device:phone:a', 'rls-tb') LIKE 'ERR:%', true, 'caller: tenant B cannot write tenant A''s');
SELECT is(pg_temp.q('rls-tb', 'legacy', 'select count(*)::text from caller_model_grants'), '0', 'caller: nor read them');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select bool_and(granted_at > now() - interval '1 minute')::text from caller_model_grants$q$), 'true', 'caller: the date is database time');
SELECT is(pg_temp.n('rls-ta', $q$update caller_model_grants set model = 'other' where voice = 'v'$q$), 'ERR:P0001', 'caller: a grant is not rewritten');
SELECT is(pg_temp.n('rls-ta', $q$update caller_model_grants set revoked_at = now(), revoked_by = 'rls-u-b' where voice = 'v'$q$), 'ERR:P0001', 'caller: taken back by a person of the tenant');
SELECT is(pg_temp.n('rls-ta', $q$update caller_model_grants set revoked_at = '2020-01-01', revoked_by = 'rls-u-a' where voice = 'v'$q$), '1', 'caller: taken back');
SELECT is(pg_temp.n('rls-ta', $q$update caller_model_grants set revoked_at = null, revoked_by = null where voice = 'v'$q$), 'ERR:P0001', 'caller: for good');
SELECT is(pg_temp.caller('device:phone:a', 'rls-ta', 'rls-u-a', 'rls-u-a2', 'v'), '1', 'caller: a new grant may follow');
SELECT is(pg_temp.n('rls-ta', 'delete from caller_model_grants'), 'ERR:P0001', 'caller: the record stays');

-- ---- MAL-02: run_cost_consents ----
CREATE FUNCTION pg_temp.price(run text, tenant text DEFAULT 'rls-ta', usr text DEFAULT 'rls-u-a', status text DEFAULT 'verified', upper_ text DEFAULT '1.5', budget text DEFAULT '2') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format($q$insert into run_cost_consents (run_id, tenant_id, user_id, quote_id, status, upper_bound_usd, task_budget_usd, consented_at)
    values (%L, 'rls-ta', %L, repeat('a', 64), %L, %L, %L, '2020-01-01')$q$, run, usr, status, upper_, budget)) $f$;
SELECT is(pg_temp.price('rls-ru-a'), 'ERR:P0001', 'price: not for a run that is under way');
SELECT is(pg_temp.price('rls-ru-b'), 'ERR:P0001', 'price: not for another tenant''s run');
SELECT is(pg_temp.price('rls-ru-old', 'rls-ta', 'rls-u-b'), 'ERR:P0001', 'price: nor by another tenant''s person');
SELECT is(pg_temp.price('rls-ru-old', 'rls-ta', 'rls-u-a', 'unverified', '1.5'), 'ERR:23514', 'price: only a verified quote has an upper bound');
SELECT is(pg_temp.price('rls-ru-old', 'rls-ta', 'rls-u-a', 'verified', NULL), 'ERR:23514', 'price: and always has one');
SELECT is(pg_temp.price('rls-ru-old', 'rls-ta', 'rls-u-a', 'unbounded', NULL, '2'), 'ERR:23514', 'price: unbounded means no task budget');
SELECT is(pg_temp.price('rls-ru-old', 'rls-tb') LIKE 'ERR:%', true, 'price: tenant B cannot write tenant A''s');
SELECT is(pg_temp.price('rls-ru-old'), '1', 'price: recorded before the start');
SELECT is(pg_temp.price('rls-ru-old'), 'ERR:23505', 'price: once per run');
SELECT is(pg_temp.price('rls-ru-t', 'rls-ta', 'rls-u-a', 'unbounded', NULL, NULL), '1', 'price: approved without a limit stays empty, not zero');
SELECT is(pg_temp.n('rls-ta', $q$update run_cost_consents set upper_bound_usd = 9$q$), 'ERR:P0001', 'price: never changed');
SELECT is(pg_temp.n('rls-ta', 'delete from run_cost_consents'), 'ERR:P0001', 'price: nor removed while the run exists');
SELECT is(pg_temp.q('rls-tb', 'legacy', 'select count(*)::text from run_cost_consents'), '0', 'price: tenant B reads none');
SELECT is((SELECT bool_and(consented_at > now() - interval '1 minute') FROM run_cost_consents), true, 'price: the date is database time');

-- ---- GOZ-04: run_model_costs ----
CREATE FUNCTION pg_temp.cost(tenant text, usd text, run text DEFAULT 'rls-ru-a', step text DEFAULT 'rls-rs-a', model text DEFAULT 'm', of text DEFAULT 'rls-ta') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format($q$insert into run_model_costs (tenant_id, run_id, step_id, model, cost_usd) values (%L, %L, %L, %L, %s)
    on conflict (run_id, step_id, model) do update set cost_usd = excluded.cost_usd$q$, of, run, step, model, usd)) $f$;
SELECT is(pg_temp.cost('rls-ta', '0.2'), '1', 'model cost: a step');
SELECT is(pg_temp.cost('rls-ta', '0.3', 'rls-ru-a', NULL), '1', 'model cost: the manager of the run');
SELECT is(pg_temp.cost('rls-ta', '0.4', 'rls-ru-a', NULL), '1', 'model cost: the manager''s total grows in its own row');
SELECT is(pg_temp.cost('rls-ta', '0.1'), 'ERR:P0001', 'model cost: a total never shrinks');
SELECT is(pg_temp.n('rls-ta', $q$insert into run_model_costs (tenant_id, run_id, step_id, model, cost_usd) values ('rls-ta', 'rls-ru-a', 'rls-rs-a', 'm', 0.1)
  on conflict (run_id, step_id, model) do update set cost_usd = excluded.cost_usd where run_model_costs.cost_usd < excluded.cost_usd$q$), '0', 'model cost: a late lower figure changes nothing');
SELECT is(pg_temp.cost('rls-ta', '0', 'rls-ru-a', 'rls-rs-a', 'n'), 'ERR:23514', 'model cost: zero is not a row');
SELECT is(pg_temp.cost('rls-ta', '1', 'rls-ru-a', 'rls-rs-t', 'n'), 'ERR:P0001', 'model cost: the step belongs to the run');
SELECT is(pg_temp.cost('rls-ta', '1', 'rls-ru-b', NULL, 'n'), 'ERR:P0001', 'model cost: the run belongs to the tenant');
SELECT is(pg_temp.cost(NULL, '1', 'rls-ru-b', NULL, 'n'), 'ERR:P0001', 'model cost: also when the worker writes without a tenant');
SELECT is(pg_temp.cost(NULL, '1', 'rls-ru-b', NULL, 'n', 'rls-tb'), '1', 'model cost: the worker writes it in the system scope');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select count(*) || ':' || sum(cost_usd) from run_model_costs$q$), '2:0.600000', 'model cost: tenant A reads its own two units');
SELECT is(pg_temp.n('rls-ta', $q$update run_model_costs set model = 'other' where step_id is null$q$), 'ERR:P0001', 'model cost: a row keeps its model');

-- ---- MAL-08, GOZ-10 A, MOB-12 part 1: single columns ----
SELECT is((SELECT string_agg(pg_temp.n('rls-ta', format($q$update agents set reasoning_effort = %L where id = 'rls-ag-a'$q$, v)), ',') FROM unnest(ARRAY['high', 'max', '', NULL]) v),
  '1,ERR:23514,ERR:23514,1', 'effort: low, medium, high or the model''s default');
SELECT is((SELECT count(*)::int FROM agents WHERE reasoning_effort IS NOT NULL), 0, 'effort: every present agent keeps the default');
INSERT INTO bench_suites (id, slug, name, description, tasks, updated_at) VALUES ('rls-bs', 'rls-bs', 'x', 'x', '[]', now());
SELECT is(pg_temp.o($q$insert into bench_runs (id, suite_id, provider, model, scores_by_task, score_normalised, cost_usd, duration_ms, rubric_hash) values ('rls-br', 'rls-bs', 'GROQ', 'm', '[]', 1, 0, 1, 'x')$q$), 'ERR:23514', 'rubric: a SHA-256');
SELECT is(pg_temp.o($q$insert into bench_runs (id, suite_id, provider, model, scores_by_task, score_normalised, cost_usd, duration_ms) values ('rls-br', 'rls-bs', 'GROQ', 'm', '[]', 1, 0, 1)$q$), 'ok', 'rubric: unknown stays empty');
CREATE FUNCTION pg_temp.watch(c text, sig text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.o(format($q$insert into watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until, phone_signature)
    values (%L, 'rls-ta', 'rls-u-a', '04' || repeat('3', 128), 'rls-ps-phone', %L, %L, now() + interval '30 days', %L)$q$, '04' || repeat(c, 128), 'watch:' || repeat(c, 32), 'wkey:' || repeat(c, 32), sig)) $f$;
SELECT is(pg_temp.watch('7', 'short'), 'ERR:23514', 'watch: a signature has 86 characters');
SELECT is(pg_temp.watch('7', repeat('s', 86)), 'ok', 'watch: enrolled with one');
SELECT is(pg_temp.watch('8', NULL), 'ok', 'watch: enrolled without one, as before');
SELECT is(pg_temp.o($q$update watch_credentials set phone_signature = repeat('t', 86) where key_id = 'wkey:' || repeat('8', 32)$q$), 'ERR:P0001', 'watch: never added afterwards');

-- ---- EK4-06: hosted_usage ----
CREATE FUNCTION pg_temp.used(metric text, v text, tenant text DEFAULT 'rls-ta', of text DEFAULT 'rls-ta') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format($q$insert into hosted_usage (tenant_id, metric, day, value) values (%L, %L, '2026-12-22', %s)
    on conflict (tenant_id, metric, day) do update set value = hosted_usage.value + excluded.value$q$, of, metric, v)) $f$;
SELECT is(pg_temp.used('cpu_micros', '5') || pg_temp.used('cpu_micros', '7'), '11', 'hosted use: counters add up');
SELECT is(pg_temp.q('rls-ta', 'legacy', 'select value::text from hosted_usage'), '12', 'hosted use: to the sum');
SELECT is((SELECT string_agg(pg_temp.used(m, v), ',') FROM (VALUES ('disk', '1'), ('stored_bytes', '-1'), ('stored_bytes', '9007199254740992')) x(m, v)),
  'ERR:23514,ERR:23514,ERR:23514', 'hosted use: the three known measures, a safe whole number');
SELECT is(pg_temp.used('cpu_micros', '1', 'rls-tb') LIKE 'ERR:%', true, 'hosted use: tenant B cannot add to tenant A');
SELECT is(pg_temp.q('rls-tb', 'legacy', 'select count(*)::text from hosted_usage'), '0', 'hosted use: nor read it');
SELECT is(pg_temp.used('cpu_micros', '1', NULL, 'rls-ta') LIKE 'ERR:%', true, 'hosted use: nothing is counted without a tenant');

-- ---- KOD-10: a metered CLI session ----
CREATE FUNCTION pg_temp.hold(call text, kind text, usr text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n('rls-ta', format($q$insert into spend_session_holds (tenant_id, call_id, binding, session_kind, session_id, model, key_source, payer, maximum, state, user_id)
    values ('rls-ta', %L, 'b', %L, 's', 'm', 'tenant', 'tenant', 100, 'open', %L)$q$, call, kind, usr)) $f$;
SELECT is(pg_temp.hold('c1', 'code', NULL), 'ERR:23514', 'code hold: names its person');
SELECT is(pg_temp.hold('c1', 'code', 'rls-u-b'), 'ERR:P0001', 'code hold: who belongs to the tenant');
SELECT is(pg_temp.hold('c1', 'code', 'rls-u-a'), '1', 'code hold: stored');
SELECT is(pg_temp.hold('c2', 'research', NULL), '1', 'code hold: the older kinds need no person');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set user_id = 'rls-u-a2' where call_id = 'c1'$q$), 'ERR:P0001', 'code hold: the person never changes');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set state = 'settled', actual = 40 where call_id = 'c1'$q$), '1', 'code hold: settles');
SELECT is(pg_temp.n('rls-ta', 'delete from spend_session_holds'), 'ERR:P0001', 'code hold: stays while the tenant exists');

-- ---- ENT-06: connector amounts below a cent ----
INSERT INTO connectors (id, slug, name, vendor, description, mcp_server_url, updated_at) VALUES ('rls-k', 'rls-k', 'K', 'v', 'd', 'https://x.example.invalid', now());
INSERT INTO tenant_connectors (id, tenant_id, connector_id, encrypted_credentials, spend_usd, updated_at) VALUES ('rls-i-a', 'rls-ta', 'rls-k', 'x', 99999999.99, now());
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select spend_usd::text from tenant_connector_spend$q$), '99999999.990000', 'connector spend: the largest old amount still fits');
UPDATE tenant_connector_spend SET spend_usd = 0;
SELECT is(pg_temp.n('rls-ta', $q$update tenant_connector_spend set spend_usd = spend_usd + 0.004$q$) || pg_temp.n('rls-ta', $q$update tenant_connector_spend set spend_usd = spend_usd + 0.004$q$)
  || ':' || pg_temp.q('rls-ta', 'legacy', $q$select spend_usd::text from tenant_connector_spend$q$), '11:0.008000', 'connector spend: two costs of 0.004 count as 0.008');

-- ---- OTO-09 b R1: webhook_sender_grants ----
CREATE FUNCTION pg_temp.sender(by_ text, pipe text DEFAULT 'rls-pl-a', hash text DEFAULT repeat('a', 64), tenant text DEFAULT 'rls-ta', sealed text DEFAULT 'sealed') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format($q$insert into webhook_sender_grants (tenant_id, pipeline_id, sender_hash, sender_sealed, granted_by, granted_at) values ('rls-ta', %L, %L, %L, %L, '2020-01-01')$q$, pipe, hash, sealed, by_)) $f$;
SELECT is(pg_temp.sender('rls-u-a'), 'ERR:P0001', 'sender: a plain member cannot consent for the tenant');
SELECT is(pg_temp.sender('rls-u-b2'), 'ERR:P0001', 'sender: nor another tenant''s owner');
SELECT is(pg_temp.sender('rls-u-a2', 'rls-pl-b'), 'ERR:P0001', 'sender: nor for another tenant''s pipeline');
SELECT is(pg_temp.sender('rls-u-a2', 'rls-pl-a', 'someone@example.invalid'), 'ERR:23514', 'sender: the address itself is not a key');
SELECT is(pg_temp.sender('rls-u-a2', 'rls-pl-a', repeat('a', 64), 'rls-ta', NULL), 'ERR:23514', 'sender: a live grant can be shown to the tenant');
SELECT is(pg_temp.sender('rls-u-a2'), '1', 'sender: the owner consents');
SELECT is(pg_temp.sender('rls-u-a3'), 'ERR:23505', 'sender: one live grant per sender and pipeline');
SELECT is(pg_temp.sender('rls-u-a3', 'rls-pl-a', repeat('b', 64)), '1', 'sender: an admin consents too');
SELECT is(pg_temp.sender('rls-u-a2', 'rls-pl-a', repeat('c', 64), 'rls-tb') LIKE 'ERR:%', true, 'sender: tenant B cannot write tenant A''s');
SELECT is(pg_temp.q('rls-tb', 'legacy', 'select count(*)::text from webhook_sender_grants'), '0', 'sender: nor read them');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_sender_grants set sender_hash = repeat('d', 64) where sender_hash = repeat('a', 64)$q$), 'ERR:P0001', 'sender: a grant is not moved to another address');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_sender_grants set revoked_by = 'rls-u-b2' where sender_hash = repeat('a', 64)$q$), 'ERR:P0001', 'sender: another tenant''s person cannot be named as the one who took it back');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_sender_grants set revoked_by = 'rls-u-a' where sender_hash = repeat('a', 64)$q$), '1', 'sender: taken back');
SELECT is((SELECT (revoked_at IS NOT NULL)::text || (sender_sealed IS NULL)::text || (granted_at > now() - interval '1 minute')::text FROM webhook_sender_grants WHERE sender_hash = repeat('a', 64)),
  'truetruetrue', 'sender: which destroys the address, in database time');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_sender_grants set revoked_at = null, revoked_by = null, sender_sealed = 'x' where sender_hash = repeat('a', 64)$q$), 'ERR:P0001', 'sender: for good');
SELECT is(pg_temp.n('rls-ta', 'delete from webhook_sender_grants'), 'ERR:P0001', 'sender: the record stays with its pipeline');

-- ---- OTO-06: a work session of one schedule ----
UPDATE companies SET status = 'ACTIVE';
INSERT INTO pipelines (id, company_id, name, trigger, updated_at) VALUES
  ('rls-pl-s', 'rls-co-a', 'S', 'SCHEDULED', now()), ('rls-pl-s2', 'rls-co-a', 'S2', 'SCHEDULED', now()), ('rls-pl-sb', 'rls-co-b', 'SB', 'SCHEDULED', now());
CREATE FUNCTION pg_temp.sess(n text, pipe text, usr text DEFAULT 'rls-u-a') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n('rls-ta', format($q$insert into work_sessions (id, tenant_id, company_id, owner_id, schedule_pipeline_id) values (%L, 'rls-ta', 'rls-co-a', %L, %L)$q$,
    '00000000-0000-4000-8000-0000000000' || n, usr, pipe)) $f$;
CREATE FUNCTION pg_temp.join_run(id text, sess text, pipe text, trig text, usr text DEFAULT 'rls-u-a') RETURNS text LANGUAGE plpgsql AS $f$
DECLARE r text;
BEGIN
  PERFORM set_config('app.work_session', '00000000-0000-4000-8000-0000000000' || sess, true);
  r := pg_temp.n('rls-ta', format($q$insert into runs (id, pipeline_id, tenant_id, workspace_id, owner_user_id, trigger, updated_at) values (%L, %L, 'rls-ta', 'rls-co-a', %L, %L, now())$q$, id, pipe, usr, trig));
  PERFORM set_config('app.work_session', '', true);
  RETURN r || ':' || (SELECT count(*) FROM work_session_runs WHERE run_id = id);
END $f$;
SELECT is(pg_temp.sess('d0', NULL), '1', 'schedule: an interactive session opens as before');
SELECT is(pg_temp.sess('d1', 'rls-pl-a'), 'ERR:P0001', 'schedule: a pipeline without a schedule has no session');
SELECT is(pg_temp.sess('d1', 'rls-pl-sb'), 'ERR:P0001', 'schedule: nor has another tenant''s');
SELECT is(pg_temp.sess('d1', 'rls-pl-s', 'rls-u-a2'), 'ERR:P0001', 'schedule: not for somebody outside the company');
SELECT is(pg_temp.sess('d1', 'rls-pl-s'), '1', 'schedule: opened for a member');
SELECT is(pg_temp.sess('d2', 'rls-pl-s'), 'ERR:23505', 'schedule: one open session');
SELECT is(pg_temp.sess('d2', 'rls-pl-s2'), '1', 'schedule: another schedule has its own');
SELECT is(pg_temp.join_run('rls-ru-s1', 'd1', 'rls-pl-s', 'scheduled'), '1:1', 'schedule: its run joins');
SELECT is(pg_temp.join_run('rls-ru-s2', 'd1', 'rls-pl-s', 'manual'), 'ERR:P0001:0', 'schedule: a manual run does not');
SELECT is(pg_temp.join_run('rls-ru-s2', 'd0', 'rls-pl-s', 'scheduled'), 'ERR:P0001:0', 'schedule: and a scheduled run not an interactive session');
SELECT is(pg_temp.join_run('rls-ru-s2', 'd2', 'rls-pl-s', 'scheduled'), 'ERR:P0001:0', 'schedule: nor the session of another schedule');
SELECT is(pg_temp.join_run('rls-ru-s2', 'd1', 'rls-pl-s', 'scheduled', 'rls-u-a2'), 'ERR:P0001:0', 'schedule: nor for another person');
SELECT is(pg_temp.join_run('rls-ru-m1', 'd0', 'rls-pl-a', 'manual'), '1:1', 'schedule: a manual run joins an interactive session as before');
SELECT set_config('app.work_session', '00000000-0000-4000-8000-0000000000d1', true);
SELECT is(pg_temp.n('rls-tb', $q$insert into runs (id, pipeline_id, tenant_id, workspace_id, owner_user_id, trigger, updated_at) values ('rls-ru-s3', 'rls-pl-sb', 'rls-tb', 'rls-co-b', 'rls-u-b', 'scheduled', now())$q$),
  'ERR:P0001', 'schedule: another tenant''s run does not join');
SELECT set_config('app.work_session', '', true);
DELETE FROM company_members WHERE company_id = 'rls-co-a' AND user_id = 'rls-u-a';
SELECT is(pg_temp.join_run('rls-ru-s2', 'd1', 'rls-pl-s', 'scheduled'), 'ERR:P0001:0', 'schedule: nor one of a person who has left the company');
INSERT INTO company_members (id, tenant_id, company_id, user_id) VALUES ('rls-cm-a', 'rls-ta', 'rls-co-a', 'rls-u-a');
UPDATE pipelines SET trigger = 'MANUAL' WHERE id = 'rls-pl-s2';
SELECT is(pg_temp.join_run('rls-ru-s2', 'd2', 'rls-pl-s2', 'scheduled'), 'ERR:P0001:0', 'schedule: nothing joins once the schedule is off');
SELECT is(pg_temp.n('rls-ta', $q$update work_sessions set schedule_pipeline_id = null, revision = revision + 1 where schedule_pipeline_id = 'rls-pl-s'$q$), 'ERR:P0001', 'schedule: a session never changes its schedule');
SELECT is(pg_temp.n('rls-ta', $q$update work_sessions set closed = true, revision = revision + 1 where schedule_pipeline_id = 'rls-pl-s'$q$), '1', 'schedule: closed');
SELECT is(pg_temp.join_run('rls-ru-s2', 'd1', 'rls-pl-s', 'scheduled'), 'ERR:P0001:0', 'schedule: a closed session takes no run');
SELECT is(pg_temp.sess('d3', 'rls-pl-s'), '1', 'schedule: a new one may follow');
SELECT is(pg_temp.n('rls-ta', $q$delete from work_sessions where schedule_pipeline_id = 'rls-pl-s'$q$), 'ERR:P0001', 'schedule: a session is not deleted by hand');
SELECT is(pg_temp.n('rls-ta', $q$delete from pipelines where id = 'rls-pl-s'$q$), '1', 'schedule: the pipeline can be deleted with sessions and runs');
SELECT is((SELECT count(*)::int FROM work_sessions WHERE schedule_pipeline_id = 'rls-pl-s') + (SELECT count(*)::int FROM work_session_runs WHERE run_id = 'rls-ru-s1'), 0, 'schedule: which takes them along');

-- ---- Everything leaves with its owner ----
DELETE FROM runs WHERE id = 'rls-ru-old';
SELECT is((SELECT count(*)::int FROM run_cost_consents), 1, 'a removed run takes its price consent with it');
DELETE FROM users WHERE id = 'rls-u-a';
SELECT is((SELECT bool_and(closed AND owner_id IS NULL) FROM work_sessions), true, 'a removed person''s sessions close, a schedule''s too');
SELECT is((SELECT count(*)::int FROM caller_model_grants), 0, 'a removed person takes the grants of the own installations along');
SELECT is((SELECT count(*)::int FROM spend_session_holds WHERE user_id = 'rls-u-a'), 1, 'but not the record of what was spent');
DELETE FROM pipelines WHERE id = 'rls-pl-a';
SELECT is((SELECT count(*)::int FROM webhook_sender_grants) + (SELECT count(*)::int FROM run_model_costs WHERE tenant_id = 'rls-ta'), 0, 'a removed pipeline takes senders and model costs along');
DELETE FROM tenants WHERE id = 'rls-ta';
SELECT is((SELECT count(*)::int FROM hosted_usage) + (SELECT count(*)::int FROM spend_session_holds) + (SELECT count(*)::int FROM artifact_drafts), 0, 'a removed tenant leaves nothing in the new tables');
SELECT * FROM finish();
ROLLBACK;
