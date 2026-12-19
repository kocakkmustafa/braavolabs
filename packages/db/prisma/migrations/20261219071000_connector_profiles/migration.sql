ALTER TABLE "tenant_connectors"
  ADD COLUMN "profile" TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN "account_revision" TEXT NOT NULL DEFAULT 'legacy',
  DROP CONSTRAINT "tenant_connectors_tenant_id_connector_id_unique",
  ADD CONSTRAINT "tenant_connector_profile_unique" UNIQUE ("tenant_id", "connector_id", "profile");
