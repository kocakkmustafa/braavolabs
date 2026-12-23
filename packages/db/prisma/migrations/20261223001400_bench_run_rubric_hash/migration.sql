-- Schema batch 5 (GOZ-10 part A). Additive. Hash of the scoring rules a score was made with.
-- NULL = unknown: comparable with other unknown rows only, as today.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE bench_runs ADD COLUMN rubric_hash TEXT NULL;
ALTER TABLE bench_runs ADD CONSTRAINT bench_runs_rubric_hash_check
  CHECK (rubric_hash ~ '^[0-9a-f]{64}$') NOT VALID;
COMMIT;
