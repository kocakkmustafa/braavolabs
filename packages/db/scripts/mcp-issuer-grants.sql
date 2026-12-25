-- Privileges of the isolated MCP issuer. Idempotent: re-run after each
-- migration that changes them, on a role created by mcp-issuer-role.sql.
-- The issuer never writes ledger id or recorded_at, and never designates.
BEGIN;
GRANT USAGE ON SCHEMA public TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, plan) ON tenants TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, authority_version, tenant_id, role) ON users TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, tenant_id, role, company_id, user_id) ON company_members TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, tenant_id, status) ON companies TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, company_id, role, tools, autonomy) ON agents TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, slug, version, mcp_server_url, auth_method, is_approved, visibility) ON connectors TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, tenant_id, connector_id, profile, encrypted_credentials, audience, scopes,
  cached_tools_manifest, is_enabled, revoked_at, spend_cap_usd, spend_usd) ON tenant_connectors TO aicos_mcp_issuer;
-- ENT-06: the cap check reads the amount here once the code moves over.
GRANT SELECT (installation_id, tenant_id, spend_usd) ON tenant_connector_spend TO aicos_mcp_issuer;
GRANT SELECT ON entitlement_events TO aicos_mcp_issuer;
GRANT SELECT, INSERT, UPDATE (id, provider_account_ref, source_revision, baseline, restriction, expires_at,
  granted_by, grant_ref, granted_at)
  ON mcp_bindings TO aicos_mcp_issuer;
-- Read the designated operators, append the grant ledger. Never designate.
GRANT SELECT ON mcp_issuer_operators TO aicos_mcp_issuer;
GRANT SELECT ON mcp_binding_grants TO aicos_mcp_issuer;
-- Drop any broader earlier grant first (this also drops column grants).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON mcp_binding_grants FROM aicos_mcp_issuer;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON mcp_issuer_operators FROM aicos_mcp_issuer;
GRANT INSERT (tenant_id, binding_id, previous_id, action, account_id, agent_id, installation_id, tool_name,
  source_revision, provider_account_ref, baseline, restriction, operator_id, grant_ref, expires_at)
  ON mcp_binding_grants TO aicos_mcp_issuer;
COMMIT;
