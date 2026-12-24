-- Schema batch 6 (BIL-01). Every present row is NULL. Reads the table without stopping writes.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE execution_assignments VALIDATE CONSTRAINT execution_assignments_ended_reason_check;
COMMIT;
