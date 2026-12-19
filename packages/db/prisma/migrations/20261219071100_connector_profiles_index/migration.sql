-- Prisma requires a standalone concurrent build. Bound timeouts at session level,
-- per scripts/check-migration-safety.mjs (SET in this file would cause SQLSTATE 25001).
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "tenant_connector_profile_unique"
  ON "tenant_connectors" ("tenant_id", "connector_id", "profile");
