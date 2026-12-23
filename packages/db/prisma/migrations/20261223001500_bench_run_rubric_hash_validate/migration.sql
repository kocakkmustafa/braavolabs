-- Schema batch 5 (GOZ-10). Reads the table without stopping writes, so it has its own file.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE bench_runs VALIDATE CONSTRAINT bench_runs_rubric_hash_check;
COMMIT;
