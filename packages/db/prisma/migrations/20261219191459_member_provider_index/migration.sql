-- Standalone concurrent builds cannot include SET. Bound timeouts at session level.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS company_members_tenant_id_id_key
  ON company_members(tenant_id, id);
