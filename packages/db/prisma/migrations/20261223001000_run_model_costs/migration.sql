-- Schema batch 5 (GOZ-04). Additive: one table, nothing writes it yet. The recorded cost of a
-- step (or of the run's manager) per model. cost_usd is the total so far, never one call.
-- No row = not known per model, never zero.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE run_model_costs (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NULL,               -- NULL = the manager of the run
  model TEXT NOT NULL CHECK (char_length(model) BETWEEN 1 AND 256),
  cost_usd NUMERIC(10,6) NOT NULL CHECK (cost_usd > 0),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT run_model_costs_pkey PRIMARY KEY (id),
  CONSTRAINT run_model_costs_run_id_fkey FOREIGN KEY (run_id)
    REFERENCES runs(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT run_model_costs_step_id_fkey FOREIGN KEY (step_id)
    REFERENCES run_steps(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT run_model_costs_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX run_model_costs_unit ON run_model_costs (run_id, step_id, model) NULLS NOT DISTINCT;
CREATE INDEX run_model_costs_step_id_idx ON run_model_costs(step_id);
CREATE INDEX run_model_costs_tenant_id_idx ON run_model_costs(tenant_id);
ALTER TABLE run_model_costs ENABLE ROW LEVEL SECURITY;
-- The pipeline worker writes run_steps in the system scope as well; same rule here.
CREATE POLICY tenant_rls ON run_model_costs
  USING (current_tenant_id() IS NULL OR tenant_id = current_tenant_id());

CREATE FUNCTION guard_run_model_cost() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.runs r
      JOIN public.pipelines p ON p.id = r.pipeline_id
      JOIN public.companies c ON c.id = p.company_id
      WHERE r.id = NEW.run_id AND c.tenant_id = NEW.tenant_id
        AND (NEW.step_id IS NULL OR EXISTS (
          SELECT FROM public.run_steps s WHERE s.id = NEW.step_id AND s.run_id = r.id));
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid model cost'; END IF;
  ELSIF (NEW.id, NEW.tenant_id, NEW.run_id, NEW.step_id, NEW.model) IS DISTINCT FROM
        (OLD.id, OLD.tenant_id, OLD.run_id, OLD.step_id, OLD.model)
     OR NEW.cost_usd < OLD.cost_usd THEN
    RAISE EXCEPTION 'invalid model cost';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_run_model_cost() FROM PUBLIC;
CREATE TRIGGER guard_run_model_cost BEFORE INSERT OR UPDATE ON run_model_costs
  FOR EACH ROW EXECUTE FUNCTION guard_run_model_cost();
COMMIT;
