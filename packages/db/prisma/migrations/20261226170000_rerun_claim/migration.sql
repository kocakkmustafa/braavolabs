-- MAL-01, GUV-03: a person's rerun of a step on a run that is over can reserve money (PROVIDER_SPEND_CAP, default off).
-- Additive: one nullable column without a default, no row is rewritten, no index, no backfill. Older code never writes the
-- mark, and for a row without it the function below decides exactly as that of 20261217165000 did.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- The claim time of an attempt that a person asked for on a run that is over: the same moment as its started_at.
ALTER TABLE run_steps ADD COLUMN IF NOT EXISTS rerun_claim timestamptz(3);

CREATE OR REPLACE FUNCTION guard_spend_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' THEN RAISE EXCEPTION 'invalid initial hold'; END IF;
    -- Stop and step takeover serialize with the final admission check.
    PERFORM 1 FROM public.runs r
      JOIN public.pipelines p ON p.id = r.pipeline_id
      JOIN public.companies c ON c.id = p.company_id
      JOIN public.run_steps s ON s.run_id = r.id
      JOIN public.agents a ON a.id = s.agent_id AND a.company_id = c.id
      WHERE r.id = NEW.run_id AND c.tenant_id = NEW.tenant_id
        AND p.id = NEW.project_id AND c.id = NEW.company_id AND c.status = 'ACTIVE'
        AND s.id = NEW.step_id AND s.status = 'RUNNING' AND a.id = NEW.agent_id
        AND s.started_at = (NEW.claim_at AT TIME ZONE 'UTC')
        -- A run at work; or a run that is over, for the one attempt a person asked to repeat, while its mark names this very
        -- claim. A run that is paused, waiting, cancelled or not started yet is neither.
        AND (r.status = 'RUNNING' OR (r.status IN ('FAILED', 'COMPLETED')
          AND s.rerun_claim IS NOT NULL AND s.started_at = (s.rerun_claim AT TIME ZONE 'UTC')))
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
COMMIT;
