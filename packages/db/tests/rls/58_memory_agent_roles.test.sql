-- SOH-08, which agent roles read a memory item (migration 20261231220000_memory_agent_roles): the two columns follow the
-- tenant policy of memory_items, and the check holds for the runtime role too. Rolled back.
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

SELECT is(count(*)::int, 0, 'a row written without them has no limit') FROM memory_items WHERE id LIKE 'rls-mi-%' AND (role_limited OR agent_roles <> '{}');

SELECT is(pg_temp.n('rls-ta', $q$update memory_items set role_limited = true, agent_roles = '{writer}' where id = 'rls-mi-a1'$q$, m), '1',
  'the own tenant sets it (' || m || ')') FROM modes ORDER BY m;
UPDATE memory_items SET role_limited = true, agent_roles = '{writer}' WHERE id = 'rls-mi-a1';
SELECT is(pg_temp.q('rls-ta', m, $q$select count(*)::text from memory_items where 'writer' = any(agent_roles)$q$), '1',
  'and reads it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.q('rls-tb', m, $q$select count(*)::text from memory_items where 'writer' = any(agent_roles)$q$), '0',
  'another tenant does not find it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$update memory_items set role_limited = false, agent_roles = '{}' where id = 'rls-mi-a1'$q$, m), '0',
  'nor takes it back (' || m || ')') FROM modes ORDER BY m;

SELECT is(pg_temp.n('rls-ta', 'update memory_items set ' || change || ' where id = ''rls-mi-a1''', m), 'ERR:23514', change || ' is refused (' || m || ')')
  FROM modes, (VALUES ('role_limited = false'), ('agent_roles = ARRAY[NULL]::text[]')) v(change) ORDER BY change, m;
SELECT is(pg_temp.n('rls-ta', $q$update memory_items set agent_roles = '{}' where id = 'rls-mi-a1'$q$, m), '1', 'a limit without a role is one (' || m || ')') FROM modes ORDER BY m;

SELECT * FROM finish();
ROLLBACK;
