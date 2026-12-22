-- Schema batch 5 (OTO-06). Every present row is NULL, so this reads and changes nothing.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE work_sessions VALIDATE CONSTRAINT work_sessions_schedule_pipeline_id_fkey;
COMMIT;
