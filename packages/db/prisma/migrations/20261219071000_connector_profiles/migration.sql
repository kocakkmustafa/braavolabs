SET lock_timeout = '3s';
SET statement_timeout = '30s';
ALTER TABLE "tenant_connectors"
  ADD COLUMN IF NOT EXISTS "profile" TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS "account_revision" TEXT NOT NULL DEFAULT 'legacy';
