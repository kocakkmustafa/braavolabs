SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Only an independent issuer can attest the account. No runtime write policy.
CREATE TABLE mcp_bindings (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL REFERENCES tenant_connectors(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  provider_account_ref TEXT NOT NULL CHECK (provider_account_ref ~ '^[0-9a-f]{64}$'),
  source_revision TEXT NOT NULL CHECK (source_revision ~ '^[0-9a-f]{64}$'),
  baseline TEXT NOT NULL CHECK (baseline IN ('deny', 'require-approval')),
  restriction TEXT NOT NULL CHECK (restriction IN ('deny', 'require-approval')),
  expires_at TIMESTAMPTZ(3) NOT NULL
);
CREATE UNIQUE INDEX mcp_binding_target ON mcp_bindings(tenant_id,account_id,agent_id,installation_id,tool_name);
ALTER TABLE mcp_bindings ENABLE ROW LEVEL SECURITY;
CREATE POLICY binding_read ON mcp_bindings FOR SELECT USING (tenant_id = current_tenant_id());
COMMIT;
