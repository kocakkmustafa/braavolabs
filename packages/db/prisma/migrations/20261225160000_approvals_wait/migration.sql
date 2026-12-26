-- OTO-02: an approval that waits until a person decides (modules/approval/open-ended.ts, switch APPROVALS_WAIT, default off).
-- Additive: constant defaults and nullable columns, no row is rewritten, no index, no backfill. Nothing writes the
-- mark while the switch is off, and for a row without it the function below is word for word that of 20261218010000.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS open_ended boolean NOT NULL DEFAULT false;
-- One quiet reminder a day of what still waits. Without a known time zone none is sent.
-- reminded_on: the person's own calendar day of the last one, written by compare-and-set.
ALTER TABLE notification_prefs
  ADD COLUMN IF NOT EXISTS approval_reminders boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS time_zone text,
  ADD COLUMN IF NOT EXISTS reminded_on date;

CREATE OR REPLACE FUNCTION enforce_approval_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamp;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Never repair a malformed exact grant or extend an explicit deadline.
    IF NEW.status = 'PENDING' AND NEW.action_hash IS NULL AND NEW.nonce IS NULL AND NOT NEW.open_ended THEN
      NEW.expires_at := LEAST(NEW.expires_at, NEW.created_at + interval '24 hours');
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'PENDING' AND (NEW.status = 'APPROVED' OR
      (NEW.status = 'REJECTED' AND NEW.decided_by IS NOT NULL)) THEN
    IF OLD.open_ended THEN
      -- Only a date the row really carries ends it: the asking program's own, or a signing window on the phone.
      IF OLD.expires_at IS NOT NULL AND
         (NOT isfinite(OLD.expires_at) OR OLD.expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')) THEN
        RETURN NULL;
      END IF;
      RETURN NEW;
    END IF;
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
COMMIT;
