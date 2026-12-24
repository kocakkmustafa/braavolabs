-- Schema batch 6 (EK1-06). Checks the rows from before the wider rule of 20261224000400. Reads the table without
-- stopping writes, so on its own: a lock timeout here leaves the table of that migration whole.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE caller_model_grants VALIDATE CONSTRAINT caller_model_grants_application_id_check;
COMMIT;
