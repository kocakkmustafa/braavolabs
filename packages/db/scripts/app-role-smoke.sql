-- BRA-163: application smoke query for the restricted runtime role `aicos_app`, after a restore.
-- Runs as the session user (the owner or any superuser; the role itself is NOLOGIN) and switches to
-- `aicos_app` with SET LOCAL ROLE, with a tenant context set the way the application sets it.
-- One SELECT and one INSERT (zero rows: the privilege check happens at plan time, no data is written),
-- all inside a transaction that is rolled back. Fails with 42501 when the grants are missing.
--
--   psql -X -v ON_ERROR_STOP=1 -f packages/db/scripts/app-role-smoke.sql <database>

BEGIN;
SET LOCAL ROLE aicos_app;
SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true);
SELECT count(*) FROM tenants;
INSERT INTO tenants SELECT * FROM tenants LIMIT 0;
ROLLBACK;
