SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- The hourly sweep already caps pending decisions at 24 hours. Apply the
-- same deadline at the write, after any row lock wait. No legacy backfill.
CREATE FUNCTION enforce_approval_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamp;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Never repair a malformed exact grant or extend an explicit deadline.
    IF NEW.status = 'PENDING' AND NEW.action_hash IS NULL AND NEW.nonce IS NULL THEN
      NEW.expires_at := LEAST(NEW.expires_at, NEW.created_at + interval '24 hours');
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'PENDING' AND (NEW.status = 'APPROVED' OR
      (NEW.status = 'REJECTED' AND NEW.decided_by IS NOT NULL)) THEN
    deadline := LEAST(OLD.expires_at, OLD.created_at + interval '24 hours');
    IF NOT isfinite(deadline) OR deadline <= (clock_timestamp() AT TIME ZONE 'UTC') OR
       (OLD.expires_at IS NULL AND (OLD.action_hash IS NOT NULL OR OLD.nonce IS NOT NULL)) THEN
      -- Preserve the existing CAS contract: zero updated rows, no side effects.
      RETURN NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER approval_deadline BEFORE INSERT OR UPDATE OF status ON approvals
  FOR EACH ROW EXECUTE FUNCTION enforce_approval_deadline();
COMMIT;
