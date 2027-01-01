-- Skill texts a company shares (migration 20270101110000_team_skills) as an RLS-subject role with the runtime role's grants
-- (pg_temp.q runs as rls_probe). Rolled back.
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

INSERT INTO team_skills (id, tenant_id, company_id, name, description, content, sha256, author_id)
  SELECT 'rls-ts-' || t, 'rls-t' || t, (SELECT min(id) FROM companies WHERE tenant_id = 'rls-t' || t), 'note', 'd', 'text ' || t, 'x', 'rls-u-' || t FROM (VALUES ('a'), ('b')) v(t);

SELECT is(pg_temp.q('rls-ta', m, 'select string_agg(content, '','') from team_skills'), 'text a', 'a tenant sees its own only (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.q(NULL, m, 'select count(*)::text from team_skills'), CASE m WHEN 'closed' THEN '0' ELSE '2' END, 'without a tenant (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$update team_skills set content = 'other' where id = 'rls-ts-a'$q$, m), '0', 'another tenant changes nothing (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$delete from team_skills where id = 'rls-ts-a'$q$, m), '0', 'nor takes it away (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update team_skills set tenant_id = 'rls-tb'$q$, m), 'ERR:42501', 'a row cannot be handed to another tenant (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$insert into team_skills (id, tenant_id, company_id, name, description, content, sha256) select 'rls-ts-c', 'rls-ta', company_id, 'more', 'd', 'c', 'x' from team_skills limit 1$q$, m), 'ERR:42501',
  'nor written for it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update team_skills set content = ''$q$, m), 'ERR:23514', 'an empty text is refused (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update team_skills set content = repeat('é', 32769)$q$, m), 'ERR:23514', 'and one over 64 KB (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update team_skills set content = repeat('é', 32768)$q$), '1', 'the runtime role writes its own');

DELETE FROM users WHERE id = 'rls-u-a';
SELECT is((SELECT count(*)::int FROM team_skills WHERE id = 'rls-ts-a' AND author_id IS NULL), 1, 'the text stays when its author goes');
SELECT is(pg_temp.n('rls-ta', 'delete from team_skills'), '1', 'the runtime role takes its own away');

SELECT * FROM finish();
ROLLBACK;
