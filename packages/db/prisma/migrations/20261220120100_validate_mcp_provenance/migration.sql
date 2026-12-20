SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE mcp_bindings VALIDATE CONSTRAINT mcp_binding_provenance;
COMMIT;
