-- The mark as free of an installed connector (migration 20270101100000_connector_free_mark): no install has it or the note of a cost by itself, and the
-- columns follow the tenant policy of tenant_connectors. Rolled back.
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
INSERT INTO connectors (id, slug, name, vendor, description, mcp_server_url, updated_at) VALUES ('rls-k', 'rls-k', 'k', 'v', 'd', 'https://k.example.invalid', now());
INSERT INTO tenant_connectors (id, tenant_id, connector_id, encrypted_credentials, updated_at) VALUES ('rls-i-a', 'rls-ta', 'rls-k', 'x', now());

SELECT is((SELECT marked_free FROM tenant_connectors WHERE id = 'rls-i-a'), false, 'an install written without it is not marked');
SELECT is((SELECT cost_reported FROM tenant_connectors WHERE id = 'rls-i-a'), false, 'nor has it reported a cost');
SELECT is(pg_temp.n('rls-tb', $q$update tenant_connectors set cost_reported = true where id = 'rls-i-a'$q$, m), '0',
  'another tenant cannot note a cost (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-tb', $q$update tenant_connectors set marked_free = true where id = 'rls-i-a'$q$, m), '0',
  'another tenant cannot mark it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', $q$update tenant_connectors set marked_free = true where id = 'rls-i-a'$q$, m), '1',
  'the own tenant can (' || m || ')') FROM modes ORDER BY m;
UPDATE tenant_connectors SET marked_free = true WHERE id = 'rls-i-a';
SELECT is(pg_temp.q('rls-tb', m, 'select count(*)::text from tenant_connectors where marked_free'), '0',
  'another tenant does not see it (' || m || ')') FROM modes ORDER BY m;
SELECT is(pg_temp.n('rls-ta', 'update tenant_connectors set marked_free = null where id = ''rls-i-a''', m), 'ERR:23502', 'never unknown (' || m || ')') FROM modes ORDER BY m;

SELECT * FROM finish();
ROLLBACK;
