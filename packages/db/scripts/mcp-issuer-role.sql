-- One-time DBA provisioning after migration. Never inherit an existing role.
-- Keep NOLOGIN until a separate operator environment is approved. The role's
-- privileges are in mcp-issuer-grants.sql; run that file alone when the role
-- already exists.
BEGIN;
CREATE ROLE aicos_mcp_issuer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
COMMIT;
\ir mcp-issuer-grants.sql
