-- Schema batch 4 (MAL-01 request 2). Additive only: one table, nothing reads it yet.
-- Run-less spend holds for research, compare and cascade calls outside a run.
-- spend_holds stays bound to a RUNNING step. Customer key only, so key_source and
-- payer are fixed. company_id NULL = the session names no company: the hold counts
-- against the tenant budget only, and the consumer keeps refusing while any
-- company budget is set. The consumer admits under the spend_fences row lock.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE spend_session_holds (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  call_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  -- NULL = the session names no company: it counts against the tenant budget only.
  company_id TEXT,
  session_kind TEXT NOT NULL CHECK (session_kind IN ('research','compare','cascade')),
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,
  key_source TEXT NOT NULL CHECK (key_source = 'tenant'),
  payer TEXT NOT NULL CHECK (payer = 'tenant'),
  maximum BIGINT NOT NULL CHECK (maximum > 0),
  state TEXT NOT NULL,
  actual BIGINT CHECK (actual >= 0),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  closed_at TIMESTAMPTZ(3),
  CONSTRAINT spend_session_holds_pkey PRIMARY KEY (tenant_id, call_id),
  CHECK ((state = 'open' AND actual IS NULL AND closed_at IS NULL) OR
         (state = 'cancelled' AND actual IS NULL AND closed_at IS NOT NULL) OR
         (state = 'settled' AND actual IS NOT NULL AND closed_at IS NOT NULL))
);
CREATE INDEX spend_session_holds_tenant_id_state_closed_at_idx ON spend_session_holds(tenant_id, state, closed_at);
ALTER TABLE spend_session_holds ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON spend_session_holds USING (tenant_id = current_tenant_id());

CREATE FUNCTION guard_spend_session_hold() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' THEN RAISE EXCEPTION 'invalid initial hold'; END IF;
    PERFORM 1 FROM public.tenants WHERE id = NEW.tenant_id FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown spend tenant'; END IF;
    IF NEW.company_id IS NOT NULL THEN
      PERFORM 1 FROM public.companies
        WHERE id = NEW.company_id AND tenant_id = NEW.tenant_id AND status = 'ACTIVE' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'inactive spend company'; END IF;
    END IF;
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
REVOKE ALL ON FUNCTION guard_spend_session_hold() FROM PUBLIC;
CREATE TRIGGER spend_session_hold_transition BEFORE INSERT OR UPDATE ON spend_session_holds
  FOR EACH ROW EXECUTE FUNCTION guard_spend_session_hold();
CREATE TRIGGER retain_spend_session_hold BEFORE DELETE ON spend_session_holds
  FOR EACH ROW EXECUTE FUNCTION retain_spend_state();
COMMIT;
