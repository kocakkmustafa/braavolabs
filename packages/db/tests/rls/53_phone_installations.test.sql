-- EK1-06, migration 20261224000400: the lasting key of a phone, as the owner (what the guards say)
-- and as an RLS-subject role with the runtime role's grants (pg_temp.q runs as rls_probe). Rolled
-- back. What needs the real pairing executor or two transactions belongs to the database test of the
-- enrollment in the API.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(28);
-- One data-changing statement as the runtime role; answers the number of rows.
CREATE FUNCTION pg_temp.n(tenant text, sql text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, 'legacy', 'with x as (' || sql || ' returning 1) select count(*)::text from x') $f$;
CREATE FUNCTION pg_temp.o(sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN EXECUTE sql; RETURN 'ok'; EXCEPTION WHEN OTHERS THEN RETURN 'ERR:' || SQLSTATE; END $f$;

SET LOCAL session_replication_role = replica;
INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash, device_id, key_id, authorized_at, valid_until, enrolled_at, revoked_at)
SELECT '04' || repeat(k, 128), 'rls-t' || t, 'rls-u-' || t, 's' || k, 'p' || k, repeat(k, 64), 'phone-' || k, 'key-' || k, now(), now() + interval '1 minute',
  CASE WHEN k <> 'c' THEN now() END, CASE WHEN k = 'd' THEN now() END
FROM (VALUES ('a', 'a'), ('b', 'b'), ('c', 'a'), ('d', 'a'), ('e', 'a')) v(k, t);
SET LOCAL session_replication_role = origin;

CREATE FUNCTION pg_temp.phone(n text, device text DEFAULT 'a', login text DEFAULT NULL, usr text DEFAULT 'rls-u-a', revoked text DEFAULT NULL) RETURNS text LANGUAGE sql AS $f$
  SELECT format($q$insert into phone_installations (installation_id, tenant_id, user_id, key_id, public_key, device_key, push_session, enrolled_at, revoked_at)
    values (%L, 'rls-ta', %L, gen_random_uuid(), %L, %L, %L, '2020-01-01', %L)$q$,
    '00000000-0000-8000-8000-0000000000' || n, usr, '04' || repeat(n, 64), '04' || repeat(device, 128), coalesce(login, 'login-' || n), revoked) $f$;
SELECT is(pg_temp.o(pg_temp.phone('01')), 'ok', 'enrolled for a live paired phone');
SELECT is(pg_temp.n('rls-ta', pg_temp.phone('02')), 'ERR:42501', 'the runtime role adds none');
SELECT is(pg_temp.o(pg_temp.phone('01') || ' on conflict do nothing'), 'ok', 'the same key sent again is skipped');
SELECT is((SELECT (revoked_at IS NULL)::text FROM phone_installations), 'true', 'and stays alive');
SELECT is((SELECT string_agg(pg_temp.o(pg_temp.phone('02', d)), ',') FROM unnest(ARRAY['b', 'c', 'd', 'f']) d),
  'ERR:P0001,ERR:P0001,ERR:P0001,ERR:P0001', 'not for a foreign, unconfirmed, revoked or unknown phone');
SELECT is(pg_temp.o(pg_temp.phone('02', 'a', NULL, 'rls-u-b')), 'ERR:P0001', 'not for a person of another tenant');
SELECT is(pg_temp.o(pg_temp.phone('02', 'a', NULL, 'rls-u-a', '2020-01-01')), 'ERR:P0001', 'not born revoked');
-- Runs a statement, reads, and takes the statement back.
CREATE FUNCTION pg_temp.after(sql text, look text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE seen text;
BEGIN EXECUTE sql; EXECUTE look INTO seen; RAISE EXCEPTION USING ERRCODE = 'ZZ001', MESSAGE = seen;
EXCEPTION WHEN SQLSTATE 'ZZ001' THEN RETURN SQLERRM; END $f$;
SELECT is(pg_temp.after(pg_temp.phone('02', 'a', 'login-01'), $q$SELECT string_agg(right(installation_id::text, 2) || (revoked_at IS NULL)::text, ',' ORDER BY installation_id)
    || ':' || (SELECT string_agg(right(resource_id, 2) || (details ->> 'reason'), ',') FROM activity_log WHERE action = 'phone_installation.revoked') FROM phone_installations$q$),
  '01false,02true:01replaced', 'one live key per login: a new one ends the one before, on record');
SELECT is(pg_temp.after(pg_temp.phone('02', 'a', 'login-01') || '; ' || pg_temp.phone('01') || ' on conflict do nothing', $q$SELECT string_agg(right(installation_id::text, 2) || (revoked_at IS NULL)::text, ',' ORDER BY installation_id)
  FROM phone_installations$q$), '01false,02true', 'a late repeat of the replaced key leaves the new one alive');
SELECT is(pg_temp.after(pg_temp.phone('02'), 'SELECT count(*)::text FROM phone_installations WHERE revoked_at IS NULL'), '2', 'another login keeps its own');
SELECT is(pg_temp.o(pg_temp.phone('02', 'a', '')), 'ERR:23514', 'a login is named');
SELECT is(pg_temp.o(pg_temp.phone('aa')), 'ERR:23514', 'the paired key is not its own lasting key');
SELECT is((SELECT (enrolled_at > now() - interval '1 minute')::text FROM phone_installations), 'true', 'the date is database time');
SELECT is(pg_temp.q('rls-ta', 'legacy', 'select count(*)::text from phone_installations'), '1', 'its tenant sees it');
SELECT is(pg_temp.q('rls-tb', 'legacy', 'select count(*)::text from phone_installations'), '0', 'another tenant does not');
SELECT is(pg_temp.q(NULL, 'legacy', 'select count(*)::text from phone_installations'), '0', 'nor does a session without a tenant');
SELECT is(pg_temp.n('rls-tb', 'update phone_installations set revoked_at = now()'), '0', 'nor can another tenant revoke it');

CREATE FUNCTION pg_temp.caller(app text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n('rls-ta', format($q$insert into caller_model_grants (tenant_id, user_id, application_id, operation, provider, model, granted_by)
    values ('rls-ta', 'rls-u-a', %L, 'media.generate', 'FAL', 'm', 'rls-u-a')$q$, app)) $f$;
SELECT is(pg_temp.caller('phone:00000000-0000-8000-8000-000000000001'), '1', 'a grant for the live key');
SELECT is(pg_temp.caller('phone:00000000-0000-8000-8000-000000000002') || ',' || pg_temp.caller('phone:x'), 'ERR:P0001,ERR:P0001', 'none for an unknown one');

SELECT is(pg_temp.n('rls-ta', $q$update phone_installations set push_session = 'other'$q$), 'ERR:P0001', 'nothing but the revocation changes');
SELECT is(pg_temp.n('rls-ta', $q$update phone_installations set revoked_at = '2020-01-01'$q$), '1', 'the runtime role revokes');
SELECT is((SELECT (revoked_at > now() - interval '1 minute')::text FROM phone_installations), 'true', 'in database time');
SELECT is(pg_temp.o('update phone_installations set revoked_at = NULL') || ',' || pg_temp.o('update phone_installations set revoked_at = now()'),
  'ERR:P0001,ERR:P0001', 'for good');
SELECT is(pg_temp.o(pg_temp.phone('01')) || ',' || pg_temp.o(pg_temp.phone('02', 'a', 'login-01')), 'ERR:23505,ok', 'the key is spent, the login is free again');
SELECT is(pg_temp.n('rls-ta', 'delete from phone_installations'), 'ERR:P0001', 'the record stays');

SELECT is(pg_temp.o(pg_temp.phone('03', 'e')) || ',' || pg_temp.n('rls-ta', $q$update device_credentials set revoked_at = now() where key_id = 'key-a'$q$), 'ok,1', 'the paired phone is revoked by the runtime role');
SELECT is((SELECT string_agg(right(installation_id::text, 2) || (revoked_at IS NULL)::text, ',' ORDER BY installation_id) FROM phone_installations)
   || ':' || (SELECT count(*) FROM activity_log WHERE action = 'phone_installation.revoked' AND tenant_id = 'rls-ta' AND actor = 'rls-u-a'),
  '01false,02false,03true:1', 'and takes its own keys along, on record');
DELETE FROM users WHERE id = 'rls-u-a';
SELECT is((SELECT count(*)::int FROM phone_installations), 0, 'a removed person takes them all along');
SELECT * FROM finish();
ROLLBACK;
