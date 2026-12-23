-- Schema batch 5 (KOD-10). Reads the table without stopping writes, so it has its own file.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE spend_session_holds VALIDATE CONSTRAINT spend_session_holds_session_kind_check;
ALTER TABLE spend_session_holds VALIDATE CONSTRAINT spend_session_holds_code_user_check;
COMMIT;
