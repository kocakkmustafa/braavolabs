-- Schema batch 5 (EKP-03 c). Reads the table without stopping writes, so it has its own file.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE runs VALIDATE CONSTRAINT runs_owner_consent_check;
ALTER TABLE runs VALIDATE CONSTRAINT runs_member_payer_check;
COMMIT;
