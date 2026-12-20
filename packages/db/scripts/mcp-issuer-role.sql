-- One-time DBA provisioning after migration. Never inherit an existing role.
-- Keep NOLOGIN until a separate operator environment is approved.
BEGIN;
CREATE ROLE aicos_mcp_issuer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, plan) ON tenants TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, tenant_id, role) ON users TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, tenant_id, role, company_id, user_id) ON company_members TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, tenant_id, status) ON companies TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, company_id, role, tools, autonomy) ON agents TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, slug, version, mcp_server_url, auth_method, is_approved, visibility) ON connectors TO aicos_mcp_issuer;
GRANT SELECT (id, xmin, tenant_id, connector_id, profile, encrypted_credentials, audience, scopes,
  cached_tools_manifest, is_enabled, revoked_at, spend_cap_usd, spend_usd) ON tenant_connectors TO aicos_mcp_issuer;
GRANT SELECT ON entitlement_events TO aicos_mcp_issuer;
GRANT SELECT, INSERT, UPDATE (id, provider_account_ref, source_revision, baseline, restriction, expires_at,
  granted_by, grant_ref, granted_at)
  ON mcp_bindings TO aicos_mcp_issuer;
-- Read the designated operators, append the grant ledger. Never designate.
GRANT SELECT ON mcp_issuer_operators TO aicos_mcp_issuer;
GRANT SELECT, INSERT ON mcp_binding_grants TO aicos_mcp_issuer;
COMMIT;
