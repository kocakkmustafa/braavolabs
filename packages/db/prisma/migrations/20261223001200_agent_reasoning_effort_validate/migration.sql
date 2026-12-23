-- Schema batch 5 (MAL-08). Reads the table without stopping writes, so it has its own file.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE agents VALIDATE CONSTRAINT agents_reasoning_effort_check;
COMMIT;
