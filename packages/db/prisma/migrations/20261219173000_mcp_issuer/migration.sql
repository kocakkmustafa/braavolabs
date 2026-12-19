SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- No role provisioning or runtime grants. SET ROLE cannot impersonate this login.
CREATE POLICY binding_issue ON mcp_bindings FOR INSERT WITH CHECK (
  current_user = 'aicos_mcp_issuer' AND session_user = current_user AND tenant_id = current_tenant_id()
);
CREATE POLICY binding_replace ON mcp_bindings FOR UPDATE USING (
  current_user = 'aicos_mcp_issuer' AND session_user = current_user AND tenant_id = current_tenant_id()
);
COMMIT;
