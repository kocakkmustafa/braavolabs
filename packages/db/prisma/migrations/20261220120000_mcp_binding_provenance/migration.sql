SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- ONY-14. Who granted MCP authority. Operators are designated per tenant by the
-- migration owner only: no write policy exists, so neither the runtime role nor
-- the isolated issuer can designate itself. Revoke by setting revoked_at.
CREATE TABLE mcp_issuer_operators (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  id TEXT NOT NULL CHECK (id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  provisioned_by TEXT NOT NULL CHECK (provisioned_by ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  provisioned_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ(3),
  CONSTRAINT mcp_issuer_operators_pkey PRIMARY KEY (tenant_id, id)
);
ALTER TABLE mcp_issuer_operators ENABLE ROW LEVEL SECURITY;
CREATE POLICY operator_read ON mcp_issuer_operators FOR SELECT USING (tenant_id = current_tenant_id());

-- Append-only grant ledger. Only the isolated issuer login inserts, and never
-- id or recorded_at (database time). No update or delete policy. One approval
-- record per grant or revocation in a tenant. A live binding must equal its
-- latest ledger row for the target in every field.
CREATE TABLE mcp_binding_grants (
  id TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  binding_id TEXT NOT NULL,
  previous_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('issue', 'revoke')),
  account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  source_revision TEXT CHECK (source_revision ~ '^[0-9a-f]{64}$'),
  provider_account_ref TEXT CHECK (provider_account_ref ~ '^[0-9a-f]{64}$'),
  baseline TEXT NOT NULL CHECK (baseline IN ('deny', 'require-approval')),
  restriction TEXT NOT NULL CHECK (restriction IN ('deny', 'require-approval')),
  operator_id TEXT NOT NULL,
  grant_ref TEXT NOT NULL CHECK (grant_ref ~ '^[A-Z0-9][A-Z0-9._:/-]{2,79}$'),
  recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT mcp_binding_grants_pkey PRIMARY KEY (id),
  CONSTRAINT mcp_binding_grants_tenant_id_operator_id_fkey FOREIGN KEY (tenant_id, operator_id)
    REFERENCES mcp_issuer_operators(tenant_id, id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  CHECK ((action = 'issue') = (source_revision IS NOT NULL AND provider_account_ref IS NOT NULL)),
  CHECK (expires_at <= recorded_at + interval '5 minutes'),
  CHECK (action = 'issue' OR expires_at = 'epoch'::timestamptz)
);
CREATE UNIQUE INDEX mcp_grant_ref ON mcp_binding_grants(tenant_id, grant_ref);
CREATE UNIQUE INDEX mcp_grant_binding ON mcp_binding_grants(tenant_id, binding_id);
CREATE INDEX mcp_grant_operator ON mcp_binding_grants(tenant_id, operator_id);
CREATE INDEX mcp_grant_target ON mcp_binding_grants(tenant_id, account_id, agent_id, installation_id, tool_name, recorded_at);
ALTER TABLE mcp_binding_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY grant_read ON mcp_binding_grants FOR SELECT USING (tenant_id = current_tenant_id());
CREATE POLICY grant_record ON mcp_binding_grants FOR INSERT WITH CHECK (
  current_user = 'aicos_mcp_issuer' AND session_user = current_user AND tenant_id = current_tenant_id()
);

-- Provenance on the live binding. Written only by the issuer together with the
-- ledger entry. All three are set or none. Rows without it never grant.
ALTER TABLE mcp_bindings
  ADD COLUMN granted_by TEXT,
  ADD COLUMN grant_ref TEXT,
  ADD COLUMN granted_at TIMESTAMPTZ(3),
  ADD CONSTRAINT mcp_binding_provenance CHECK (
    num_nonnulls(granted_by, grant_ref, granted_at) IN (0, 3)
    AND granted_by ~ '^[a-z0-9][a-z0-9._-]{2,63}$'
    AND grant_ref ~ '^[A-Z0-9][A-Z0-9._:/-]{2,79}$') NOT VALID;
COMMIT;
