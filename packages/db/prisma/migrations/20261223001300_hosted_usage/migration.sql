-- Schema batch 5 (EK4-06). Additive: one table, nothing writes it yet. Measured hosted use per
-- tenant and UTC day. No row = not measured, never 0. Counters add up; stored_bytes is a daily
-- sample and is never summed. Quota numbers need no column.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE hosted_usage (
  tenant_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('cpu_micros','stored_bytes','notification_attempts')),
  day DATE NOT NULL,
  value BIGINT NOT NULL CHECK (value BETWEEN 0 AND 9007199254740991),
  measured_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT hosted_usage_pkey PRIMARY KEY (tenant_id, metric, day),
  CONSTRAINT hosted_usage_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
ALTER TABLE hosted_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON hosted_usage USING (tenant_id = current_tenant_id());
COMMIT;
