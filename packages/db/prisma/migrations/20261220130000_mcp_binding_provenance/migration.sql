SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Who granted a binding. Written only by the isolated issuer together with the
-- binding. All three are set or none. Rows without provenance never grant.
ALTER TABLE mcp_bindings
  ADD COLUMN granted_by TEXT CHECK (granted_by ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  ADD COLUMN grant_ref TEXT CHECK (grant_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,79}$'),
  ADD COLUMN granted_at TIMESTAMPTZ(3),
  ADD CONSTRAINT mcp_binding_provenance CHECK (
    (granted_by IS NULL AND grant_ref IS NULL AND granted_at IS NULL) OR
    (granted_by IS NOT NULL AND grant_ref IS NOT NULL AND granted_at IS NOT NULL));
COMMIT;
