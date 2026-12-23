-- Schema batch 5 (MAL-08). Additive. NULL = the model's own default, as today.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE agents ADD COLUMN reasoning_effort TEXT NULL;   -- NULL = the model's own default, as today
ALTER TABLE agents ADD CONSTRAINT agents_reasoning_effort_check
  CHECK (reasoning_effort IN ('low','medium','high')) NOT VALID;
COMMIT;
