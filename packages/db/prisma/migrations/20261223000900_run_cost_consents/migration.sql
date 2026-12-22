-- Schema batch 5 (MAL-02). Additive: one table, nothing writes it yet. The price a person
-- approved before the run started. Consent to a price, not to pay with one's own key
-- (runs.owner_consent_user_id); neither sets the other. No row = no recorded consent (every
-- older run). An empty upper bound = approved without a verified limit, never 0.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE run_cost_consents (
  run_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,           -- who approved; no FK, the record outlives the account
  quote_id TEXT NOT NULL CHECK (quote_id ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL CHECK (status IN ('verified','unverified','unbounded')),
  upper_bound_usd NUMERIC(18,6) NULL CHECK (upper_bound_usd >= 0),
  task_budget_usd NUMERIC(18,6) NULL CHECK (task_budget_usd >= 0),
  consented_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT run_cost_consents_pkey PRIMARY KEY (run_id),
  CONSTRAINT run_cost_consents_run_id_fkey FOREIGN KEY (run_id)
    REFERENCES runs(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT run_cost_consents_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  -- As in buildRunCostQuote: only a verified quote has an upper bound; unbounded has no budget.
  CONSTRAINT run_cost_consents_bound CHECK ((status = 'verified') = (upper_bound_usd IS NOT NULL)),
  CONSTRAINT run_cost_consents_budget CHECK ((status = 'unbounded') = (task_budget_usd IS NULL))
);
CREATE INDEX run_cost_consents_tenant_id_idx ON run_cost_consents(tenant_id);
ALTER TABLE run_cost_consents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON run_cost_consents USING (tenant_id = current_tenant_id());

CREATE FUNCTION guard_run_cost_consent() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'immutable cost consent'; END IF;
  PERFORM 1 FROM public.runs r JOIN public.users u ON u.id = NEW.user_id AND u.tenant_id = NEW.tenant_id
    WHERE r.id = NEW.run_id AND r.tenant_id = NEW.tenant_id
      AND (r.status = 'PENDING' OR (r.status = 'WAITING_APPROVAL' AND left(r.id, 5) = 'pr16_')) -- paired review
      AND r.started_at IS NULL
    FOR NO KEY UPDATE OF r; -- the run cannot start before this commits; a second consent waits here
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid cost consent'; END IF;
  NEW.consented_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_run_cost_consent() FROM PUBLIC;
CREATE TRIGGER guard_run_cost_consent BEFORE INSERT OR UPDATE ON run_cost_consents
  FOR EACH ROW EXECUTE FUNCTION guard_run_cost_consent();
CREATE TRIGGER retain_run_cost_consent BEFORE DELETE ON run_cost_consents
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('runs', 'run_id');
COMMIT;
