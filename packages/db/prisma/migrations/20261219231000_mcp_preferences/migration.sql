SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Account restrictions survive issuer rotation. They cannot issue bindings.
CREATE TABLE mcp_preferences (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL REFERENCES tenant_connectors(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('allow', 'ask', 'deny')),
  revision TEXT NOT NULL
);
CREATE UNIQUE INDEX mcp_preference_target ON mcp_preferences(tenant_id,account_id,agent_id,installation_id,tool_name);
ALTER TABLE mcp_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON mcp_preferences USING (tenant_id = current_tenant_id());
COMMIT;
