-- Shared schema batch 3, 2026-12-21 (migrations 20261221200000..0100): behaviour
-- of skill_install_approvals and its two definers, as the owner and as an
-- RLS-subject role with the runtime role's grants (pg_temp.q runs as rls_probe:
-- NOSUPERUSER, NOBYPASSRLS, full DML, exactly what app-role-setup.sql gives
-- aicos_app). Rolled back. Two concurrent spends of one id need two sessions;
-- they are proven outside this suite.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(30);

UPDATE users SET role = 'OWNER' WHERE id = 'rls-u-a';
UPDATE users SET role = 'OWNER' WHERE id = 'rls-u-b';
INSERT INTO users (id, tenant_id, email, role, updated_at) VALUES
  ('rls-u-a-admin', 'rls-ta', 'rls-a-admin@example.invalid', 'ADMIN', now()),
  ('rls-u-a-member', 'rls-ta', 'rls-a-member@example.invalid', 'MEMBER', now());

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')$q$),
  'ERR:42501', 'issue: no EXECUTE without the explicit grant (no PUBLIC)');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64))::text$q$),
  'ERR:42501', 'consume: no EXECUTE without the explicit grant (no PUBLIC)');
GRANT EXECUTE ON FUNCTION issue_skill_install_approval(text,text,text,text,text,text,text,text,integer) TO rls_probe;
GRANT EXECUTE ON FUNCTION consume_skill_install_approval(text,text,text,text) TO rls_probe;

-- ---- issue ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select (x > clock_timestamp() and x <= clock_timestamp() + interval '10 minutes')::text
     from (select issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),60000) x) s$q$),
  'true', 'issue: an OWNER gets an expiry within 10 minutes of the database clock');
SELECT is((SELECT (expires_at - issued_at)::text || '|' || (consumed_at IS NULL)::text || '|' || user_id
  FROM skill_install_approvals WHERE id = '00000000-0000-4000-8000-00000000a001'),
  '00:01:00|true|rls-u-a', 'issue: both dates from one clock reading, unspent, bound to the actor');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('f',64),'update','pdf-tools','1.0.1',repeat('e',64),60000)::text, 'null')$q$),
  'null', 'issue: a repeated id returns NULL and changes nothing');
SELECT is((SELECT decision_digest || '|' || operation FROM skill_install_approvals WHERE id = '00000000-0000-4000-8000-00000000a001'),
  repeat('d', 64) || '|install', 'issue: the stored approval is untouched by the repeat');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select (issue_skill_install_approval('rls-ta','rls-u-a-admin','00000000-0000-4000-8000-00000000a002',repeat('d',64),'recover','pdf-tools','1.0.0',repeat('e',64),600000) is not null)::text$q$),
  'true', 'issue: an ADMIN may issue, ttl 600000 ms accepted');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(issue_skill_install_approval('rls-ta','rls-u-a-member','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')$q$),
  'null', 'issue: a MEMBER is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(issue_skill_install_approval('rls-ta','rls-u-b','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')$q$),
  'null', 'issue: an actor of another tenant is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(issue_skill_install_approval('rls-tb','rls-u-b','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')$q$),
  'null', 'issue: a tenant argument other than app.tenant_id is refused');
SELECT is(pg_temp.q(NULL, 'legacy',
  $q$select coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')$q$),
  'null', 'issue: unset app.tenant_id is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),600001)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','PDF','1.0.0',repeat('e',64),60000)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000A003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'delete','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',64),0)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('D',64),'install','pdf-tools','1.0.0',repeat('e',64),60000)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0.0',repeat('e',63),60000)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools','1.0',repeat('e',64),60000)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',repeat('d',64),'install','pdf-tools',repeat('9',81),repeat('e',64),60000)::text, 'null')
     || coalesce(issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a003',NULL,'install','pdf-tools','1.0.0',repeat('e',64),NULL)::text, 'null')$q$),
  repeat('null', 10), 'issue: bad ttl (high, zero, null), name, id, operation, digest, hash or version shape returns NULL, never raises');
SELECT is((SELECT count(*)::int FROM skill_install_approvals WHERE id = '00000000-0000-4000-8000-00000000a003'), 0,
  'issue: no refused call left a row');
SELECT is((SELECT count(*)::text || '|' || min(tenant_id) || '|' || min(resource) || '|' || min(resource_id) || '|' || min(details->>'operation')
    || '|' || min(details->>'sha256') || '|' || min(actor) FROM activity_log
  WHERE action = 'skill.install.approved' AND details->>'approvalId' = '00000000-0000-4000-8000-00000000a001'),
  '1|rls-ta|skill|pdf-tools@1.0.0|install|' || repeat('e', 64) || '|rls-u-a', 'issue: exactly one audit row, none for the repeat');

-- ---- read isolation and the guard ----
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from skill_install_approvals$q$),
  '0', 'read: tenant B cannot see tenant A approvals');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into skill_install_approvals (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at)
     values ('00000000-0000-4000-8000-00000000a009', 'rls-ta', 'rls-u-a', repeat('d',64), 'install', 'pdf-tools', '1.0.0', repeat('e',64), now(), now() + interval '1 minute') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'guard: the runtime role cannot insert directly');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update skill_install_approvals set consumed_at = issued_at where id = '00000000-0000-4000-8000-00000000a001' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'guard: the runtime role cannot spend directly');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from skill_install_approvals where id = '00000000-0000-4000-8000-00000000a001' returning 1) select count(*)::text from d$q$),
  'ERR:P0001', 'guard: the runtime role cannot delete');
SELECT throws_ok($q$UPDATE skill_install_approvals SET decision_digest = repeat('f',64) WHERE id = '00000000-0000-4000-8000-00000000a001'$q$,
  'P0001', NULL, 'guard: even the owner cannot change anything but the spend');
SELECT throws_ok($q$UPDATE skill_install_approvals SET consumed_at = issued_at, user_id = 'rls-u-a-admin' WHERE id = '00000000-0000-4000-8000-00000000a001'$q$,
  'P0001', NULL, 'guard: a spend cannot rebind the approval in the same update');

-- ---- consume ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('f',64))::text
     || consume_skill_install_approval('rls-ta','rls-u-a-admin','00000000-0000-4000-8000-00000000a001',repeat('d',64))::text
     || consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000ffff',repeat('d',64))::text
     || consume_skill_install_approval('rls-ta','rls-u-a','not-a-uuid',repeat('d',64))::text$q$),
  'falsefalsefalsefalse', 'consume: wrong digest, other user, unknown or malformed id are false');
SELECT is(pg_temp.q('rls-tb', 'legacy',
  $q$select consume_skill_install_approval('rls-tb','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64))::text
     || consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64))::text$q$),
  'falsefalse', 'consume: other tenant, or a tenant argument other than app.tenant_id, is false');
SELECT is(pg_temp.q(NULL, 'legacy',
  $q$select consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64))::text$q$),
  'false', 'consume: unset app.tenant_id is false');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64))::text
     || consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a001',repeat('d',64))::text$q$),
  'truefalse', 'consume: true exactly once, the replay is false');
SELECT is((SELECT (consumed_at IS NOT NULL AND consumed_at >= issued_at AND consumed_at < expires_at)::text
  FROM skill_install_approvals WHERE id = '00000000-0000-4000-8000-00000000a001'),
  'true', 'consume: the spend is stamped inside the window');
SELECT is((SELECT count(*)::text || '|' || min(tenant_id) || '|' || min(resource) || '|' || min(resource_id) || '|' || min(details->>'operation')
    || '|' || min(actor) || '|' || (min(details->>'sha256') IS NULL)::text FROM activity_log
  WHERE action = 'skill.install.consumed' AND details->>'approvalId' = '00000000-0000-4000-8000-00000000a001'),
  '1|rls-ta|skill|pdf-tools@1.0.0|install|rls-u-a|true', 'consume: exactly one audit row');

-- ---- the same definers called by the owner (bypasses RLS, still bound by the tenant setting) ----
SELECT set_config('app.tenant_id', 'rls-ta', true);
SELECT is((issue_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a0a1',repeat('d',64),'update','pdf-tools','1.0.1',repeat('e',64),1000) IS NOT NULL)::text
  || consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a0a1',repeat('d',64))::text
  || consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a0a1',repeat('d',64))::text
  || coalesce(issue_skill_install_approval('rls-tb','rls-u-b','00000000-0000-4000-8000-00000000a0a2',repeat('d',64),'update','pdf-tools','1.0.1',repeat('e',64),1000)::text, 'null'),
  'truetruefalsenull', 'owner: issue, spend once, replay false, foreign tenant argument NULL');
SELECT set_config('app.tenant_id', '', true);

INSERT INTO skill_install_approvals (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at)
VALUES ('00000000-0000-4000-8000-00000000a00e', 'rls-ta', 'rls-u-a', repeat('d', 64), 'install', 'pdf-tools', '1.0.0', repeat('e', 64),
  now() - interval '10 minutes', now() - interval '1 millisecond');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select consume_skill_install_approval('rls-ta','rls-u-a','00000000-0000-4000-8000-00000000a00e',repeat('d',64))::text$q$),
  'false', 'consume: an expired approval is false');
SELECT throws_ok($q$INSERT INTO skill_install_approvals (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at, consumed_at)
  VALUES ('00000000-0000-4000-8000-00000000a00f', 'rls-ta', 'rls-u-a', repeat('d', 64), 'install', 'pdf-tools', '1.0.0', repeat('e', 64), now(), now() + interval '1 minute', now())$q$,
  'P0001', NULL, 'guard: a new approval is unspent, even from the owner');

-- ---- cascade ----
DELETE FROM users WHERE id = 'rls-u-a-admin';
SELECT is((SELECT count(*)::int FROM skill_install_approvals WHERE id = '00000000-0000-4000-8000-00000000a002'), 0,
  'cascade: deleting the user removes its approvals');

SELECT * FROM finish();
ROLLBACK;
