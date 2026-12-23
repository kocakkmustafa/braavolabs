-- Schema batch 5 (KOD-02, EK1-06). Reads the table without stopping writes, so it has its own file.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE executor_credentials VALIDATE CONSTRAINT executor_credentials_name_check;
ALTER TABLE executor_credentials VALIDATE CONSTRAINT executor_credentials_app_check;
COMMIT;
