-- The zone and the missed start of a schedule (migration 20270102100000_schedule_clock): both start empty, follow the tenant policy of
-- pipelines, and only the zone starts the policy of a schedule anew. Rolled back.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT * FROM no_plan();
CREATE FUNCTION pg_temp.n(tenant text, sql text, mode text DEFAULT 'legacy') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, mode, 'with x as (' || sql || ' returning 1) select count(*)::text from x') $f$;
CREATE TEMP TABLE modes(m text);
INSERT INTO modes VALUES ('legacy'), ('closed');
UPDATE pipelines SET trigger = 'SCHEDULED', schedule = '0 9 * * *' WHERE id = 'rls-pl-a';
INSERT INTO schedule_policies (pipeline_id, tenant_id, company_id, threshold) SELECT id, 'rls-ta', company_id, 2 FROM pipelines WHERE id = 'rls-pl-a';
CREATE TEMP TABLE seen AS SELECT revision FROM schedule_policies WHERE pipeline_id = 'rls-pl-a';

SELECT ok((SELECT schedule_time_zone IS NULL AND schedule_missed_at IS NULL FROM pipelines WHERE id = 'rls-pl-a'), 'a schedule written without them has neither');
SELECT is(pg_temp.n('rls-tb', $q$update pipelines set schedule_time_zone = 'Asia/Tokyo', schedule_missed_at = now() where id = 'rls-pl-a'$q$, m), '0',
  'another tenant sets neither (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update pipelines set schedule_time_zone = 'Asia/Tokyo', schedule_missed_at = now() where id = 'rls-pl-a'$q$, m), '1',
  'the own tenant sets both (' || m || ')') FROM modes ORDER BY m;

UPDATE schedule_policies p SET revision = s.revision FROM seen s WHERE p.pipeline_id = 'rls-pl-a';
UPDATE pipelines SET schedule_missed_at = now() WHERE id = 'rls-pl-a';
SELECT is((SELECT revision FROM schedule_policies WHERE pipeline_id = 'rls-pl-a'), (SELECT revision FROM seen), 'a mark is no edit of the schedule');
UPDATE pipelines SET schedule_time_zone = 'Europe/Berlin' WHERE id = 'rls-pl-a';
SELECT isnt((SELECT revision FROM schedule_policies WHERE pipeline_id = 'rls-pl-a'), (SELECT revision FROM seen), 'a new zone is one');
SELECT is((SELECT threshold FROM schedule_policies WHERE pipeline_id = 'rls-pl-a'), 2::bigint, 'and keeps the limit that was set');

SELECT * FROM finish();
ROLLBACK;
