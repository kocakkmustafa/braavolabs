-- GUV-01, the second step at sign-in (migration 20261225000200_second_steps): the app key and the recovery codes of a person
-- as an RLS-subject role with the runtime role's grants (pg_temp.q runs as rls_probe). Rolled back.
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

INSERT INTO second_steps (user_id, tenant_id, secret, confirmed_at) VALUES
  ('rls-u-a', 'rls-ta', 'sealed-a', now()), ('rls-u-b', 'rls-tb', 'sealed-b', now());
INSERT INTO second_step_recovery_codes (user_id, tenant_id, digest) VALUES
  ('rls-u-a', 'rls-ta', repeat('a', 64)), ('rls-u-b', 'rls-tb', repeat('b', 64));

-- ---- Reading, with the fail-closed switch off and on ----
SELECT is(pg_temp.q('rls-ta', m, 'select string_agg(user_id, '','') from ' || t), 'rls-u-a', format('%s: a tenant sees its own only (%s)', t, m))
  FROM modes, (VALUES ('second_steps'), ('second_step_recovery_codes')) v(t) ORDER BY t, m;
SELECT is(pg_temp.q('rls-tb', m, format('select count(*)::text from %I where user_id = ''rls-u-a''', t)), '0',
    format('%s: another tenant reads none, also by the name of the person (%s)', t, m))
  FROM modes, (VALUES ('second_steps'), ('second_step_recovery_codes')) v(t) ORDER BY t, m;
SELECT is(pg_temp.q(NULL, m, 'select count(*)::text from ' || t), CASE m WHEN 'closed' THEN '0' ELSE '2' END,
    format('%s: without a tenant (%s)', t, m))
  FROM modes, (VALUES ('second_steps'), ('second_step_recovery_codes')) v(t) ORDER BY t, m;

-- ---- Writing for another tenant ----
SELECT is(pg_temp.n('rls-tb', $q$update second_steps set confirmed_at = null, secret = 'other' where user_id = 'rls-u-a'$q$, m), '0',
  'another tenant neither switches it off nor puts its own key there (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$delete from second_steps where user_id = 'rls-u-a'$q$, m), '0', 'nor removes it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$update second_step_recovery_codes set used_at = null where user_id = 'rls-u-a'$q$, m), '0',
  'nor makes a used recovery code good again (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$delete from second_step_recovery_codes where user_id = 'rls-u-a'$q$, m), '0', 'nor removes the codes (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$insert into second_step_recovery_codes (user_id, tenant_id, digest) values ('rls-u-a', 'rls-ta', repeat('c', 64))$q$, m),
  'ERR:42501', 'nor adds a code of its own (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update second_steps set tenant_id = 'rls-tb'$q$, m), 'ERR:42501', 'a row cannot be handed to another tenant (' || m || ')') FROM modes ORDER BY m;

-- ---- The own rows ----
SELECT is(pg_temp.n('rls-ta', $q$update second_steps set last_step = 7 where user_id = 'rls-u-a'$q$), '1', 'the runtime role notes the used step');
SELECT is(pg_temp.n('rls-ta', $q$update second_step_recovery_codes set used_at = now() where user_id = 'rls-u-a' and used_at is null$q$), '1', 'and uses a recovery code');
SELECT is(pg_temp.n('rls-ta', $q$insert into second_step_recovery_codes (user_id, tenant_id, digest) values ('rls-u-a', 'rls-ta', 'plain-code')$q$), 'ERR:23514', 'a code is kept as a digest only');
SELECT is(pg_temp.n('rls-ta', $q$delete from second_steps where user_id = 'rls-u-a'$q$), '1', 'switching off removes the step');
SELECT is((SELECT string_agg(user_id, ',') FROM second_step_recovery_codes), 'rls-u-b', 'and its recovery codes with it');
DELETE FROM users WHERE id = 'rls-u-b';
SELECT is((SELECT count(*)::int FROM second_steps) + (SELECT count(*)::int FROM second_step_recovery_codes), 0, 'a removed person takes all of it along');

SELECT * FROM finish();
ROLLBACK;
