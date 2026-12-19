-- Deploy profile-aware writers before this contract step. An older pair-only
-- upsert cannot operate after the switch. Never downgrade with named rows.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Replace the pair guarantee only after PostgreSQL accepts the valid unique index.
ALTER TABLE "tenant_connectors"
  ADD CONSTRAINT "tenant_connector_profile_unique" UNIQUE USING INDEX "tenant_connector_profile_unique",
  -- squawk-ignore ban-drop-constraint
  DROP CONSTRAINT IF EXISTS "tenant_connectors_tenant_id_connector_id_unique";
COMMIT;
