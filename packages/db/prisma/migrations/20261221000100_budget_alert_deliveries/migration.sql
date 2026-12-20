-- Schema batch (AJS-03 request 2). Additive only.
-- One delivery row per (budget alert, recipient): the primary key makes the
-- drain's claim unique without the activity-log binding.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;

-- Shared by every ledger table of this batch: a row is removed only by a
-- cascade from a deleted parent (tenant or user erasure, trigger depth 2),
-- never by a direct DELETE of the runtime role.
CREATE FUNCTION retain_ledger_row() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF pg_trigger_depth() < 2 THEN RAISE EXCEPTION 'retained ledger row'; END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION retain_ledger_row() FROM PUBLIC;

CREATE TABLE budget_alert_deliveries (
  tenant_id TEXT NOT NULL,
  alert_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('sending','accepted','obsolete','retry','no-device')),
  due_at TIMESTAMPTZ(3),
  updated_at TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT budget_alert_deliveries_pkey PRIMARY KEY (tenant_id, alert_id, user_id),
  CONSTRAINT budget_alert_deliveries_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT budget_alert_deliveries_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX budget_alert_deliveries_tenant_id_outcome_due_at_idx
  ON budget_alert_deliveries(tenant_id, outcome, due_at);
ALTER TABLE budget_alert_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON budget_alert_deliveries USING (tenant_id = current_tenant_id());

-- The key never changes and attempts never go back.
CREATE FUNCTION guard_budget_alert_delivery() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF (NEW.tenant_id, NEW.alert_id, NEW.user_id) IS DISTINCT FROM (OLD.tenant_id, OLD.alert_id, OLD.user_id)
     OR NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'invalid budget alert delivery transition';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_budget_alert_delivery() FROM PUBLIC;
CREATE TRIGGER budget_alert_delivery_transition BEFORE UPDATE ON budget_alert_deliveries
  FOR EACH ROW EXECUTE FUNCTION guard_budget_alert_delivery();
CREATE TRIGGER retain_budget_alert_delivery BEFORE DELETE ON budget_alert_deliveries
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row();
COMMIT;
