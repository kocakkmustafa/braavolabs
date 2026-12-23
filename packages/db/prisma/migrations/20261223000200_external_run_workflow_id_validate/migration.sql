-- Schema batch 5 (OTO-03): reads the table without stopping writes, so it has its own file.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE external_runs VALIDATE CONSTRAINT external_runs_workflow_id_check;
COMMIT;
