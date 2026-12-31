-- ONY-13, where an ordinary decision came from (migration 20261231210000_approval_session_stamp): the two columns follow the
-- tenant policy of approvals, and the checks hold for the runtime role too. Rolled back.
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

SELECT is(count(*)::int, 0, 'a row written without them has no stamp') FROM approvals WHERE id LIKE 'rls-ap-%' AND (decided_from IS NOT NULL OR decided_session IS NOT NULL);

SELECT is(pg_temp.n('rls-ta', $q$update approvals set decided_from = 'phone', decided_session = repeat('a', 64) where id = 'rls-ap-a'$q$, m), '1',
  'the own tenant writes it (' || m || ')') FROM modes ORDER BY m;
UPDATE approvals SET decided_from = 'phone', decided_session = repeat('a', 64) WHERE id = 'rls-ap-a';
SELECT is(pg_temp.q('rls-ta', m, $q$select decided_from from approvals where decided_session = repeat('a', 64)$q$), 'phone',
  'and reads it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.q('rls-tb', m, $q$select count(*)::text from approvals where decided_session = repeat('a', 64)$q$), '0',
  'another tenant does not find it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$update approvals set decided_from = 'web' where id = 'rls-ap-a'$q$, m), '0',
  'nor changes it (' || m || ')') FROM modes ORDER BY m;

SELECT is(pg_temp.n('rls-ta', 'update approvals set ' || change || ' where id = ''rls-ap-a''', m), 'ERR:23514', change || ' is refused (' || m || ')')
  FROM modes, (VALUES ('decided_from = ''desktop'''), ('decided_from = '''''), ('decided_session = ''short'''), ('decided_session = repeat(''A'', 64)'),
    ('decided_channel = ''phone'', decided_client_id = ''c''')) v(change) ORDER BY change, m;
SELECT is(pg_temp.n('rls-ta', $q$update approvals set decided_from = null, decided_session = null, decided_channel = 'phone', decided_client_id = 'c'
  where id = 'rls-ap-a'$q$, m), '1', 'a signed decision without the stamp stays possible (' || m || ')') FROM modes ORDER BY m;

SELECT * FROM finish();
ROLLBACK;
