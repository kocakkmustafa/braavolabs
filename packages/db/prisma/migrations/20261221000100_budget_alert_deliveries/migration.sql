-- Schema batch (AJS-03 request 2). Additive only.
-- One delivery row per (budget alert, recipient): the primary key makes the
-- drain's claim unique without the activity-log binding.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;

-- Shared by every ledger table of this batch: a row is removed only while its
-- tenant, or the parent named by the trigger arguments (table, column), no
-- longer exists, i.e. by the cascade of a tenant, user or parent erasure.
-- Never by a direct DELETE, also not from a trigger the runtime role attaches
-- to a temporary table. Definer so RLS cannot hide a live parent.
CREATE FUNCTION retain_ledger_row() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE
  live boolean;
BEGIN
  IF TG_NARGS = 2 THEN
    EXECUTE format('SELECT EXISTS (SELECT FROM public.%I WHERE id::text = $1)', TG_ARGV[0])
      INTO live USING to_jsonb(OLD) ->> TG_ARGV[1];
    IF NOT live THEN RETURN OLD; END IF;
  END IF;
  IF EXISTS (SELECT FROM public.tenants WHERE id = OLD.tenant_id) THEN
    RAISE EXCEPTION 'retained ledger row';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION retain_ledger_row() FROM PUBLIC;

CREATE TABLE budget_alert_deliveries (
  tenant_id TEXT NOT NULL,
  alert_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('sending','accepted','obsolete','retry','no-device','abandoned')),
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

-- The recipient belongs to the row's tenant (RLS hides any other: fail closed).
-- The key never changes, attempts never go back, and accepted, obsolete or abandoned is final.
CREATE FUNCTION guard_budget_alert_delivery() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.users WHERE id = NEW.user_id AND tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown budget alert recipient'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.alert_id, NEW.user_id) IS DISTINCT FROM (OLD.tenant_id, OLD.alert_id, OLD.user_id)
     OR NEW.attempts < OLD.attempts
     OR (OLD.outcome IN ('accepted','obsolete','abandoned') AND NEW.outcome IS DISTINCT FROM OLD.outcome) THEN
    RAISE EXCEPTION 'invalid budget alert delivery transition';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_budget_alert_delivery() FROM PUBLIC;
CREATE TRIGGER budget_alert_delivery_transition BEFORE INSERT OR UPDATE ON budget_alert_deliveries
  FOR EACH ROW EXECUTE FUNCTION guard_budget_alert_delivery();
CREATE TRIGGER retain_budget_alert_delivery BEFORE DELETE ON budget_alert_deliveries
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('users', 'user_id');
COMMIT;
