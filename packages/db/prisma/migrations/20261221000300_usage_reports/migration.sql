-- Schema batch (MAL-01 request 3). Additive only.
-- Server store for UsageReports from a CLI or desktop executor that holds the
-- provider key itself. Metadata only: never prompts, content or keys.
-- Immutable after insert: an identical redelivery is a duplicate, a different
-- one a conflict (decided by the consumer on the primary key).
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE usage_reports (
  tenant_id TEXT NOT NULL,
  call_id TEXT NOT NULL CHECK (call_id ~ '^[A-Za-z0-9_:.-]{1,200}$'),
  binding TEXT NOT NULL,
  company_id TEXT NOT NULL,
  project_id TEXT,
  agent_id TEXT,
  run_id TEXT,
  route TEXT NOT NULL CHECK (route IN ('tenant-key','local','subscription')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens BIGINT CHECK (input_tokens >= 0),
  output_tokens BIGINT CHECK (output_tokens >= 0),
  -- NULL = cost unknown (never written as 0).
  cost_micros BIGINT CHECK (cost_micros >= 0),
  reported_at TIMESTAMPTZ(3) NOT NULL,
  received_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT usage_reports_pkey PRIMARY KEY (tenant_id, call_id),
  CONSTRAINT usage_reports_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX usage_reports_tenant_id_company_id_received_at_idx ON usage_reports(tenant_id, company_id, received_at);
ALTER TABLE usage_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON usage_reports USING (tenant_id = current_tenant_id());

CREATE FUNCTION guard_usage_report() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'immutable usage report'; END IF;
  NEW.received_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_usage_report() FROM PUBLIC;
CREATE TRIGGER usage_report_immutable BEFORE INSERT OR UPDATE ON usage_reports
  FOR EACH ROW EXECUTE FUNCTION guard_usage_report();
CREATE TRIGGER retain_usage_report BEFORE DELETE ON usage_reports
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row();
COMMIT;
