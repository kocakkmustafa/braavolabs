-- Schema batch 6 (BIL-01). Additive: why an assignment ended. NULL = not recorded, as in every
-- present row and in every row that an older API ends. The first end wins: nothing sets `ended`
-- back, and every writer asks for `NOT ended`.
-- computer: the computer's own `end` · settled: its result arrived · revoked: the computer or the
-- account was taken away · lease: it went silent · run, step: that row changed under it.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE execution_assignments ADD COLUMN ended_reason TEXT NULL;
ALTER TABLE execution_assignments ADD CONSTRAINT execution_assignments_ended_reason_check
  CHECK (ended_reason IS NULL OR (ended AND ended_reason IN ('computer','settled','revoked','lease','run','step'))) NOT VALID;

-- Body of 20261219171000 plus the reason.
CREATE OR REPLACE FUNCTION end_execution_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    UPDATE execution_assignments SET ended = true, ended_reason = 'run' WHERE run_id = OLD.id AND NOT ended;
  ELSE
    UPDATE execution_assignments SET ended = true, ended_reason = 'step' WHERE step_id = OLD.id AND NOT ended;
  END IF;
  RETURN NEW;
END;
$$;
COMMIT;
