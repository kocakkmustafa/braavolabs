SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE slack_installations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT UNIQUE NOT NULL REFERENCES tenants(id) ON UPDATE CASCADE ON DELETE CASCADE,
  team_id TEXT UNIQUE NOT NULL,
  team_name TEXT NOT NULL,
  bot_user_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  scopes TEXT[] NOT NULL,
  sealed TEXT NOT NULL,
  revoking BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE slack_installations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON slack_installations USING (tenant_id = current_tenant_id());
-- Only the signed webhook resolves an installation before binding its tenant.
CREATE POLICY slack_lookup ON slack_installations FOR SELECT
  USING (current_setting('app.system_scope', true) = 'on');
COMMIT;
