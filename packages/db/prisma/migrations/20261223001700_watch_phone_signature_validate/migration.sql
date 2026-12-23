-- Schema batch 5 (MOB-12). Reads the table without stopping writes, so it has its own file.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE watch_credentials VALIDATE CONSTRAINT watch_credentials_phone_signature_check;
COMMIT;
