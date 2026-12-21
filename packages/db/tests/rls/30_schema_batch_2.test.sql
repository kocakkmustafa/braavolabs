-- Shared schema batch 2, 2026-12-21 (migrations 20261221100000..0300): behaviour
-- of every new object, as the owner and as an RLS-subject role with the runtime
-- role's grants (pg_temp.q runs as rls_probe: NOSUPERUSER, NOBYPASSRLS, full DML,
-- exactly what app-role-setup.sql gives aicos_app). Rolled back.
-- The pairing-executor path of consume_watch_grant needs a real aicos_pairing
-- login (session_user); it is proven outside this suite.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(57);

-- ---- KOD-09: coding_completion_attestations and its two definers ----
INSERT INTO executor_credentials (computer_id, tenant_id, user_id, key_id, public_key) VALUES
  ('00000000-0000-4000-8000-0000000000c1', 'rls-ta', 'rls-u-a', 'k1', '04' || repeat('a', 128)),
  ('00000000-0000-4000-8000-0000000000c2', 'rls-ta', 'rls-u-a', 'k2', '04' || repeat('b', 128)),
  ('00000000-0000-4000-8000-0000000000c3', 'rls-tb', 'rls-u-b', 'k3', '04' || repeat('c', 128));

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att1','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('R',32),60000)$q$),
  'ERR:42501', 'attest: no EXECUTE without the explicit grant (no PUBLIC)');
GRANT EXECUTE ON FUNCTION attest_coding_completion(text,text,text,text,uuid,text,text,text,text,integer) TO rls_probe;
GRANT EXECUTE ON FUNCTION consume_coding_completion(text,text,text,text,text,uuid,text) TO rls_probe;

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select created::text || '|' || receipt || '|' || (expires_at - attested_at)::text || '|' || (delivered_at is null)::text
     from attest_coding_completion('rls-ta','rls-u-a','run1','att1','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('R',32),60000)$q$),
  'true|' || repeat('R', 32) || '|00:01:00|true', 'attest: creates once, both dates from one clock reading');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select created::text || '|' || receipt from attest_coding_completion('rls-ta','rls-u-a','run1','att1','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('S',32),60000)$q$),
  'false|' || repeat('R', 32), 'attest: a repeat returns the stored row with created = false');
SELECT is((SELECT count(*)::int FROM activity_log WHERE action = 'coding.completion.attested' AND resource_id = 'run1:att1'), 1,
  'attest: exactly one audit row, none for the repeat');
SELECT is((SELECT count(*)::int FROM activity_log WHERE action LIKE 'coding.completion.%' AND details::text LIKE '%' || repeat('R', 32) || '%'), 0,
  'attest: the receipt never enters the audit');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-b','run1','att9','00000000-0000-4000-8000-0000000000c3','k3','completed',repeat('d',64),repeat('T',32),60000)$q$),
  '0', 'attest: a foreign user and computer are refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att9','00000000-0000-4000-8000-0000000000c3','k3','completed',repeat('d',64),repeat('T',32),60000)$q$),
  '0', 'attest: another user''s computer key is refused');
SELECT is(pg_temp.q('rls-tb', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att9','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('T',32),60000)$q$),
  '0', 'attest: refused when another tenant is bound');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att9','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('T',32),0)$q$),
  '0', 'attest: a zero ttl is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att9','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('T',32),86400001)$q$),
  '0', 'attest: a ttl above 24 hours is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run 1','att9','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('T',32),1000)$q$),
  '0', 'attest: a malformed run is refused');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into coding_completion_attestations (tenant_id, account, run, attempt, computer_id, key_id, outcome, work_hash, receipt, attested_at, expires_at)
     values ('rls-ta','rls-u-a','run2','att1','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('U',32),now(),now()+interval '1 minute') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'attestation: no direct insert by the runtime role');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update coding_completion_attestations set delivered_at = now(), delivered_by = computer_id returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'attestation: no direct update by the runtime role');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from coding_completion_attestations returning 1) select count(*)::text from d$q$),
  'ERR:P0001', 'attestation: no direct delete by the runtime role');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from coding_completion_attestations$q$),
  '0', 'attestation: tenant B cannot read tenant A''s rows');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att1',repeat('S',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: a wrong receipt is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att1',repeat('R',32),'00000000-0000-4000-8000-0000000000c2','k2')$q$),
  '0', 'consume: another computer of the same user is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att1',repeat('R',32),'00000000-0000-4000-8000-0000000000c1','k2')$q$),
  '0', 'consume: another key name is refused');
SELECT is(pg_temp.q('rls-tb', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att1',repeat('R',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: refused when another tenant is bound');
SELECT is(pg_temp.q(NULL, 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att1',repeat('R',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: refused without a bound tenant');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-b','run1','att1',repeat('R',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: refused for another account');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select (delivered_by = computer_id and delivered_at is not null)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att1',repeat('R',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  'true', 'consume: the attesting computer delivers once');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att1',repeat('R',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: a replay is refused');
SELECT is((SELECT count(*)::int FROM activity_log WHERE action = 'coding.completion.delivered' AND resource_id = 'run1:att1'), 1,
  'consume: exactly one delivery audit row');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att2','00000000-0000-4000-8000-0000000000c1','k1','failed',repeat('d',64),repeat('F',32),60000)$q$),
  '1', 'attest: a failed outcome is recorded');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att2',repeat('F',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: a failed attempt never delivers');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att3','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('E',32),1)$q$),
  '1', 'attest: a 1 ms ttl is valid');
SELECT pg_sleep(0.01);
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att3',repeat('E',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: an expired attestation is refused');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att5','00000000-0000-4000-8000-0000000000c2','k2','completed',repeat('d',64),repeat('G',32),60000)$q$),
  '1', 'attest: a second computer attests its own attempt');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from executor_credentials where computer_id = '00000000-0000-4000-8000-0000000000c2' returning 1) select count(*)::text from d$q$),
  '1', 'cascade: removing a computer removes its attestations (cascade runs as the owner)');
SELECT is((SELECT count(*)::int FROM coding_completion_attestations WHERE attempt = 'att5'), 0, 'cascade: the attestation is gone');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from attest_coding_completion('rls-ta','rls-u-a','run1','att4','00000000-0000-4000-8000-0000000000c1','k1','completed',repeat('d',64),repeat('V',32),60000)$q$),
  '1', 'attest: attempt before revocation');
UPDATE executor_credentials SET revoked_at = now() WHERE computer_id = '00000000-0000-4000-8000-0000000000c1';
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from consume_coding_completion('rls-ta','rls-u-a','run1','att4',repeat('V',32),'00000000-0000-4000-8000-0000000000c1','k1')$q$),
  '0', 'consume: a revoked key is refused');

-- Guard spoof: the runtime role makes its own temp pg_class claiming to own the table.
SET LOCAL ROLE rls_probe;
CREATE TEMP TABLE pg_class (oid oid, relowner oid);
INSERT INTO pg_temp.pg_class VALUES ('public.coding_completion_attestations'::regclass, 'rls_probe'::regrole);
RESET ROLE;
SELECT is((SELECT count(*)::int FROM pg_temp.pg_class), 1, 'guard spoof: a temp pg_class names the runtime role as owner');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update coding_completion_attestations set delivered_at = null, delivered_by = null returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'guard spoof: the owner check reads pg_catalog.pg_class, the write is still refused');

-- ---- OTO-01: external health columns and index ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update external_connections set late_after_sec = 299 where id = 'rls-ec-a' returning 1) select count(*)::text from u$q$),
  'ERR:23514', 'late_after_sec: below five minutes is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update external_connections set late_after_sec = 2592001 where id = 'rls-ec-a' returning 1) select count(*)::text from u$q$),
  'ERR:23514', 'late_after_sec: above thirty days is refused');
CREATE TEMP TABLE cv2 AS SELECT config_version AS v FROM external_connections WHERE id = 'rls-ec-a';
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update external_connections set late_after_sec = 604800 where id = 'rls-ec-a' returning config_version) select max(config_version)::text from u$q$),
  (SELECT v::text FROM cv2), 'late_after_sec: the runtime role sets it and config_version does not move');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update external_runs set finished_observed_at = now() where id = 'rls-er-a' returning 1) select count(*)::text from u$q$),
  '1', 'finished_observed_at: writable by the runtime role through existing grants');
SELECT is((SELECT indexdef FROM pg_indexes WHERE indexname = 'external_runs_connection_id_status_finished_at_idx'),
  'CREATE INDEX external_runs_connection_id_status_finished_at_idx ON public.external_runs USING btree (connection_id, status, finished_at DESC)',
  'external_runs: last success/failure index present');

-- ---- MOB-12: Watch keys, grants and decisions ----
-- Pairing facts and the paired approval are seeded as the owner with triggers off.
SET LOCAL session_replication_role = replica;
INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
  ('ps-o-a', 'rls-ta', 'rls-u-a', 'owner', now() - interval '1 minute', now() + interval '1 hour'),
  ('ps-f-a', 'rls-ta', 'rls-u-a', 'phone', now() - interval '1 minute', now() + interval '1 hour');
INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash, device_id, key_id,
  authorized_at, valid_until, enrolled_at, delegation_id)
VALUES ('04' || repeat('3', 128), 'rls-ta', 'rls-u-a', 'ps-o-a', 'ps-f-a', repeat('2', 64), 'phone:a', 'key:a',
  now() - interval '1 minute', now(), now() - interval '1 minute', repeat('1', 64)),
  ('04' || repeat('4', 128), 'rls-ta', 'rls-u-a', 'ps-o-a', 'ps-f-a', repeat('5', 64), 'phone:b', 'key:b',
  now() - interval '1 minute', now(), now() - interval '1 minute', repeat('6', 64));
UPDATE device_credentials SET revoked_at = now() WHERE key_id = 'key:b';
INSERT INTO approvals (id, run_id, description, tenant_id, action_hash, nonce, expires_at)
VALUES ('p16_w', 'rls-ru-a', 'watch me', 'rls-ta', 'v1:' || repeat('e', 64), 'nonce-w', now() + interval '10 minutes');
INSERT INTO paired_approvals (approval_id, tenant_id, company_id, pipeline_id, run_id, recipient_user_id, owner_session_id,
  phone_session_id, public_key, surface, relay_session_id, local_action_id, local_task_id, action_hash, expires_at)
VALUES ('p16_w', 'rls-ta', 'rls-co-a', 'rls-pl-a', 'rls-ru-a', 'rls-u-a', 'ps-o-a', 'ps-f-a', '04' || repeat('3', 128),
  'cli', 'relay-1', 'action-1', 'task-1', 'v1:' || repeat('e', 64), now() + interval '10 minutes');
SET LOCAL session_replication_role = origin;

INSERT INTO watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until)
VALUES ('04' || repeat('7', 128), 'rls-ta', 'rls-u-a', '04' || repeat('3', 128), 'ps-f-a', 'watch:' || repeat('a', 32),
  'wkey:' || repeat('a', 32), now() + interval '30 days');
SELECT pass('watch enrolment: through the user''s live phone key and its phone session');
SELECT throws_ok($q$INSERT INTO watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until)
  VALUES ('04' || repeat('8', 128), 'rls-ta', 'rls-u-a', '04' || repeat('4', 128), 'ps-f-a', 'watch:' || repeat('b', 32), 'wkey:' || repeat('b', 32), now() + interval '1 day')$q$,
  'P0001', NULL, 'watch enrolment: refused through a revoked phone key');
SELECT throws_ok($q$INSERT INTO watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until)
  VALUES ('04' || repeat('8', 128), 'rls-ta', 'rls-u-a', '04' || repeat('3', 128), 'ps-o-a', 'watch:' || repeat('b', 32), 'wkey:' || repeat('b', 32), now() + interval '1 day')$q$,
  'P0001', NULL, 'watch enrolment: refused with a session that is not the phone''s');
SELECT throws_ok($q$INSERT INTO watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until)
  VALUES ('04' || repeat('3', 128), 'rls-ta', 'rls-u-a', '04' || repeat('3', 128), 'ps-f-a', 'watch:' || repeat('b', 32), 'wkey:' || repeat('b', 32), now() + interval '1 day')$q$,
  '23514', NULL, 'watch enrolment: a phone key is never a Watch key');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select (select count(*) from watch_credentials) + (select count(*) from watch_decision_grants)$q$),
  '0', 'watch keys and grants: invisible to the runtime role');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until)
     values ('04' || repeat('9', 128), 'rls-ta', 'rls-u-a', '04' || repeat('3', 128), 'ps-f-a', 'watch:' || repeat('c', 32), 'wkey:' || repeat('c', 32), now() + interval '1 day') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'watch keys: the runtime role cannot enrol one (its guard cannot see the phone session)');

INSERT INTO watch_decision_grants (grant_id, tenant_id, approval_id, watch_public_key, action_hash, nonce, expires_at)
VALUES ('wg1_00000000-0000-4000-8000-000000000001', 'rls-ta', 'p16_w', '04' || repeat('7', 128), 'v1:' || repeat('e', 64),
  repeat('n', 32), now() + interval '60 seconds');
SELECT pass('watch grant: issued for the live paired approval with its exact action hash');
SELECT throws_ok($q$INSERT INTO watch_decision_grants (grant_id, tenant_id, approval_id, watch_public_key, action_hash, nonce, expires_at)
  VALUES ('wg1_00000000-0000-4000-8000-000000000002', 'rls-ta', 'p16_w', '04' || repeat('7', 128), 'v1:' || repeat('e', 64), repeat('n', 32), now() + interval '60 seconds')$q$,
  '23505', NULL, 'watch grant: one live grant per approval and Watch key');
SELECT throws_ok($q$INSERT INTO watch_decision_grants (grant_id, tenant_id, approval_id, watch_public_key, action_hash, nonce, expires_at)
  VALUES ('wg1_00000000-0000-4000-8000-000000000003', 'rls-ta', 'p16_w', '04' || repeat('7', 128), 'v1:' || repeat('f', 64), repeat('n', 32), now() + interval '60 seconds')$q$,
  'P0001', NULL, 'watch grant: refused for another action hash');
UPDATE watch_decision_grants SET revoked_at = now() WHERE grant_id = 'wg1_00000000-0000-4000-8000-000000000001';
SELECT throws_ok($q$UPDATE watch_decision_grants SET revoked_at = NULL WHERE grant_id = 'wg1_00000000-0000-4000-8000-000000000001'$q$,
  'P0001', NULL, 'watch grant: a revocation is final');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(consume_watch_grant('wg1_00000000-0000-4000-8000-000000000001','rls-ta','04' || repeat('7', 128),'APPROVED',repeat('s',86)), 'null')$q$),
  'ERR:42501', 'watch consume: no EXECUTE for the runtime role (no PUBLIC)');
GRANT EXECUTE ON FUNCTION consume_watch_grant(text,text,text,text,text) TO rls_probe;
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(consume_watch_grant('wg1_00000000-0000-4000-8000-000000000001','rls-ta','04' || repeat('7', 128),'APPROVED',repeat('s',86)), 'null')$q$),
  'null', 'watch consume: refuses any session that is not aicos_pairing');

INSERT INTO watch_decisions (receipt_id, tenant_id, grant_id, approval_id, action_hash, watch_key_id, decision, signature)
VALUES ('wr1_00000000-0000-4000-8000-000000000001', 'rls-ta', 'wg1_00000000-0000-4000-8000-000000000001', 'p16_w',
  'v1:' || repeat('e', 64), 'wkey:' || repeat('a', 32), 'APPROVED', repeat('s', 86));
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select decision from watch_decisions$q$),
  'APPROVED', 'watch decision: the runtime role reads its tenant''s receipt');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from watch_decisions$q$),
  '0', 'watch decision: tenant B cannot read it');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update watch_decisions set decision = 'REJECTED' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'watch decision: immutable');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into watch_decisions (receipt_id, tenant_id, grant_id, approval_id, action_hash, watch_key_id, decision, signature)
     values ('wr1_00000000-0000-4000-8000-000000000002', 'rls-ta', 'wg1_00000000-0000-4000-8000-000000000001', 'p16_w', 'v1:' || repeat('e', 64), 'wkey:' || repeat('a', 32), 'APPROVED', repeat('s', 86)) returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'watch decision: written by the definer only');

SELECT throws_ok($q$INSERT INTO watch_decision_grants (grant_id, tenant_id, approval_id, watch_public_key, action_hash, nonce, expires_at)
  VALUES ('wg1_00000000-0000-4000-8000-000000000005', 'rls-ta', 'p16_w', '04' || repeat('7', 128), 'v1:' || repeat('e', 64), repeat('n', 32), now() + interval '60 seconds')$q$,
  'P0001', NULL, 'watch grant: none once the approval has a Watch decision');

SELECT * FROM finish();
ROLLBACK;
