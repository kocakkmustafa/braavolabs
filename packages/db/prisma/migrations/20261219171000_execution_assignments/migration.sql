SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE execution_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL REFERENCES run_steps(id) ON DELETE CASCADE,
  attempt TIMESTAMPTZ(3) NOT NULL,
  session_id UUID NOT NULL,
  revision BIGINT NOT NULL,
  computer_id UUID NOT NULL,
  connection_id UUID NOT NULL,
  sequence BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  ended BOOLEAN NOT NULL DEFAULT false,
  UNIQUE(step_id, attempt)
);
ALTER TABLE execution_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON execution_assignments USING (tenant_id = current_tenant_id());

-- A pause or replaced claim cannot revive an old channel even if a later
-- resume happens to reuse the same millisecond timestamp.
CREATE INDEX execution_assignments_live_run ON execution_assignments(run_id) WHERE NOT ended;
CREATE FUNCTION end_execution_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    UPDATE execution_assignments SET ended = true WHERE run_id = OLD.id AND NOT ended;
  ELSE
    UPDATE execution_assignments SET ended = true WHERE step_id = OLD.id AND NOT ended;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER end_run_execution AFTER UPDATE ON runs FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.state IS DISTINCT FROM NEW.state
  OR OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id OR OLD.completed_at IS DISTINCT FROM NEW.completed_at)
EXECUTE FUNCTION end_execution_assignment();
CREATE TRIGGER end_step_execution AFTER UPDATE ON run_steps FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.started_at IS DISTINCT FROM NEW.started_at
  OR OLD.run_id IS DISTINCT FROM NEW.run_id OR OLD.completed_at IS DISTINCT FROM NEW.completed_at)
EXECUTE FUNCTION end_execution_assignment();
COMMIT;
