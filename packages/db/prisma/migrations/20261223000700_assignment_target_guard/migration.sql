-- Schema batch 5 (KOD-02): a run with a target is reserved by that computer only. This stops
-- another computer; the server worker must refuse such a run in code (runner.ts) before any
-- route accepts a target.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE FUNCTION guard_assignment_target() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  -- Fail closed: a run that is not visible here has no reservation either, and a step is
  -- reserved only under its own run, so its target cannot be passed by.
  PERFORM 1 FROM public.runs r JOIN public.run_steps s ON s.run_id = r.id
    WHERE r.id = NEW.run_id AND s.id = NEW.step_id
    AND (r.target_computer_id IS NULL OR r.target_computer_id = NEW.computer_id);
  IF FOUND THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'invalid assignment target'; END IF;
  -- No row and no error: reserveIn reads "no row" as "not reserved".
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION guard_assignment_target() FROM PUBLIC;
CREATE TRIGGER guard_assignment_target BEFORE INSERT OR UPDATE OF run_id, step_id, computer_id ON execution_assignments
  FOR EACH ROW EXECUTE FUNCTION guard_assignment_target();
COMMIT;
