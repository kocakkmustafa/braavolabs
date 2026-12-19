SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE job_alerts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE ON UPDATE CASCADE,
  owner_id TEXT NOT NULL,
  version TIMESTAMPTZ(3) NOT NULL,
  due_at TIMESTAMPTZ(3),
  attempts BIGINT NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'pending',
  updated_at TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX job_alerts_tenant_id_due_at_idx ON job_alerts(tenant_id, due_at);
CREATE INDEX job_alerts_run_id_idx ON job_alerts(run_id);
ALTER TABLE job_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON job_alerts USING (tenant_id = current_tenant_id());
COMMIT;
