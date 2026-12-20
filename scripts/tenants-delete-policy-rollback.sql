-- BRA-359 rollback: undoes packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql exactly.
-- Removes the four tenants_* policies that migration creates and turns row-level security on `tenants` off again,
-- which is the state the live database had before (read-out 2026-12-20: RLS off, no policy on tenants).
-- No row is read, changed or deleted. Run by scripts/tenants-delete-policy-remote.sh (mode rollback) in ONE
-- transaction (psql -1, ON_ERROR_STOP), and only when the migration ledger does NOT list the migration as applied:
-- once a regular deploy has recorded it, undoing it belongs to a new migration, not to this file.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS tenants_delete ON tenants;
DROP POLICY IF EXISTS tenants_update ON tenants;
DROP POLICY IF EXISTS tenants_insert ON tenants;
DROP POLICY IF EXISTS tenants_select ON tenants;

ALTER TABLE tenants DISABLE ROW LEVEL SECURITY;
