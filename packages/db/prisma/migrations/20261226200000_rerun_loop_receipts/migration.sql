-- MAL-06, MAL-01: a person's rerun of a step on a run that is over can count its turns (RUN_LOOP_BUDGET, default off).
-- Additive: one replaced function, no table is changed, no row is read or rewritten. Needs run_steps.rerun_claim
-- (20261226170000). Older code never writes that mark, and without it the function decides exactly as that of 20261218000000 did.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE OR REPLACE FUNCTION guard_run_loop_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous public.run_loop_receipts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() < 2 OR EXISTS (SELECT 1 FROM public.runs WHERE id = OLD.run_id) THEN
      RAISE EXCEPTION 'retained loop receipt';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' OR NOT EXISTS (
    SELECT 1 FROM public.runs r JOIN public.pipelines p ON p.id = r.pipeline_id
      JOIN public.companies c ON c.id = p.company_id
      WHERE r.id = NEW.run_id AND c.tenant_id = NEW.tenant_id
        -- A run at work; or a run that is over, while an attempt a person asked to repeat works on it: the same stand as in
        -- guard_spend_hold. A receipt names no step, so any such attempt of the run will do; the server checks which one it is.
        AND (r.status = 'RUNNING' OR (r.status IN ('FAILED', 'COMPLETED') AND c.status = 'ACTIVE' AND EXISTS (
          SELECT 1 FROM public.run_steps s JOIN public.agents a ON a.id = s.agent_id AND a.company_id = c.id
            WHERE s.run_id = r.id AND s.status = 'RUNNING'
              AND s.rerun_claim IS NOT NULL AND s.started_at = (s.rerun_claim AT TIME ZONE 'UTC'))))
  ) THEN
    RAISE EXCEPTION 'invalid loop receipt';
  END IF;
  -- The ceilings count for the whole run: a rerun goes on where the run ended.
  IF NEW.sequence > 1 THEN
    SELECT * INTO previous FROM public.run_loop_receipts
      WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id AND sequence = NEW.sequence - 1;
    IF NOT FOUND OR previous.max_turns <> NEW.max_turns OR previous.max_agent_messages <> NEW.max_agent_messages THEN
      RAISE EXCEPTION 'invalid loop predecessor';
    END IF;
  END IF;
  IF NEW.turns <> COALESCE(previous.turns, 0) + (NEW.kind = 'turn')::int OR
     NEW.agent_messages <> COALESCE(previous.agent_messages, 0) + (NEW.kind = 'agent_message')::int THEN
    RAISE EXCEPTION 'invalid loop counters';
  END IF;
  RETURN NEW;
END;
$$;
COMMIT;
