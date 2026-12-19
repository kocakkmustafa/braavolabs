SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE scoped_permissions (
  decision_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  scope_hash TEXT NOT NULL CHECK (scope_hash ~ '^[0-9a-f]{64}$'),
  duration TEXT NOT NULL CHECK (duration IN ('task','always')),
  surface TEXT NOT NULL CHECK (surface IN ('desktop','cli','phone')),
  expires_at TIMESTAMPTZ(3) NOT NULL,
  revoked_at TIMESTAMPTZ(3),
  CHECK (surface <> 'phone' OR duration <> 'always')
);
CREATE INDEX scoped_permissions_tenant_id_user_id_scope_hash_idx
  ON scoped_permissions(tenant_id,user_id,scope_hash);
ALTER TABLE scoped_permissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON scoped_permissions USING (tenant_id = current_tenant_id());
COMMIT;
