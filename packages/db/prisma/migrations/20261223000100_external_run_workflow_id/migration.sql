-- Schema batch 5 (OTO-03): the provider's workflow id, so that a retry is bound to it.
-- NULL = not seen since this change: a retry stays refused. No backfill; the poller fills it.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE external_runs ADD COLUMN workflow_id TEXT;
ALTER TABLE external_runs ADD CONSTRAINT external_runs_workflow_id_check
  CHECK (char_length(workflow_id) BETWEEN 1 AND 256) NOT VALID;

CREATE FUNCTION guard_external_workflow() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  -- An answer without the id does not erase a known one; another id is an error.
  IF NEW.workflow_id IS NULL THEN NEW.workflow_id := OLD.workflow_id; RETURN NEW; END IF;
  RAISE EXCEPTION 'external workflow changed';
END;
$$;
REVOKE ALL ON FUNCTION guard_external_workflow() FROM PUBLIC;
CREATE TRIGGER guard_external_workflow BEFORE UPDATE OF workflow_id ON external_runs
  FOR EACH ROW WHEN (OLD.workflow_id IS NOT NULL AND NEW.workflow_id IS DISTINCT FROM OLD.workflow_id)
  EXECUTE FUNCTION guard_external_workflow();
COMMIT;
