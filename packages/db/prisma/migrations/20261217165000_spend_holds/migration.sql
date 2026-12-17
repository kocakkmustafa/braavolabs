SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- One serialization point per tenant, including first use and period rollover.
CREATE TABLE spend_fences (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  target_run TEXT,
  revision BIGINT NOT NULL DEFAULT 0,
  halted BOOLEAN NOT NULL DEFAULT false,
  observed_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE spend_holds (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  call_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  company_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  claim_at TIMESTAMPTZ(3) NOT NULL,
  model TEXT NOT NULL,
  key_source TEXT NOT NULL,
  payer TEXT NOT NULL,
  maximum BIGINT NOT NULL CHECK (maximum > 0),
  state TEXT NOT NULL,
  actual BIGINT CHECK (actual >= 0),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  closed_at TIMESTAMPTZ(3),
  PRIMARY KEY (tenant_id, call_id),
  CHECK ((state = 'open' AND actual IS NULL AND closed_at IS NULL) OR
         (state = 'cancelled' AND actual IS NULL AND closed_at IS NOT NULL) OR
         (state = 'settled' AND actual IS NOT NULL AND closed_at IS NOT NULL))
);
CREATE INDEX spend_holds_tenant_id_state_closed_at_idx ON spend_holds(tenant_id,state,closed_at);
CREATE INDEX spend_holds_tenant_id_run_id_idx ON spend_holds(tenant_id,run_id);
ALTER TABLE spend_fences ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON spend_fences USING (tenant_id = current_tenant_id());
ALTER TABLE spend_holds ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON spend_holds USING (tenant_id = current_tenant_id());

CREATE FUNCTION guard_spend_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.tenant_id <> NEW.tenant_id OR (OLD.halted AND NOT NEW.halted) THEN
    RAISE EXCEPTION 'invalid spend fence';
  END IF;
  IF NEW.target_run IS NOT NULL THEN
    -- Lock limits before reading them. Concurrent edits either precede
    -- this reservation or wait for its transaction to commit.
    PERFORM 1 FROM public.runs r JOIN public.pipelines p ON p.id = r.pipeline_id
      JOIN public.companies c ON c.id = p.company_id JOIN public.tenants t ON t.id = c.tenant_id
      WHERE t.id = NEW.tenant_id AND r.id = NEW.target_run FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid spend target'; END IF;
    PERFORM 1 FROM public.run_steps WHERE run_id = NEW.target_run FOR SHARE;
    NEW.target_run := NULL;
  END IF;
  NEW.observed_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER spend_fence_update BEFORE UPDATE ON spend_fences
  FOR EACH ROW EXECUTE FUNCTION guard_spend_fence();

CREATE FUNCTION guard_spend_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' THEN RAISE EXCEPTION 'invalid initial hold'; END IF;
    -- Stop and step takeover serialize with the final admission check.
    PERFORM 1 FROM public.runs r
      JOIN public.pipelines p ON p.id = r.pipeline_id
      JOIN public.companies c ON c.id = p.company_id
      JOIN public.run_steps s ON s.run_id = r.id
      JOIN public.agents a ON a.id = s.agent_id AND a.company_id = c.id
      WHERE r.id = NEW.run_id AND r.status = 'RUNNING' AND c.tenant_id = NEW.tenant_id
        AND p.id = NEW.project_id AND c.id = NEW.company_id AND c.status = 'ACTIVE'
        AND s.id = NEW.step_id AND s.status = 'RUNNING' AND a.id = NEW.agent_id
        AND s.started_at = (NEW.claim_at AT TIME ZONE 'UTC')
      FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'inactive spend claim'; END IF;
    NEW.created_at := clock_timestamp();
  ELSE
    IF OLD.state <> 'open' OR NEW.state = 'open' OR
       (to_jsonb(NEW) - ARRAY['state','actual','closed_at']) <>
       (to_jsonb(OLD) - ARRAY['state','actual','closed_at']) THEN
      RAISE EXCEPTION 'invalid spend transition';
    END IF;
    NEW.closed_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER spend_hold_transition BEFORE INSERT OR UPDATE ON spend_holds
  FOR EACH ROW EXECUTE FUNCTION guard_spend_hold();
-- Preserve replay and halt records until tenant erasure.
CREATE FUNCTION retain_spend_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.tenants WHERE id = OLD.tenant_id) THEN
    RAISE EXCEPTION 'retained spend state';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER retain_spend_hold BEFORE DELETE ON spend_holds
  FOR EACH ROW EXECUTE FUNCTION retain_spend_state();
CREATE TRIGGER retain_spend_fence BEFORE DELETE ON spend_fences
  FOR EACH ROW EXECUTE FUNCTION retain_spend_state();
COMMIT;
