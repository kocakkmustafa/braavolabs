-- Schema batch 6 (MOB-12). Checks the rows from before the wider rules of 20261224000600. Reads both
-- tables without stopping writes, so on its own.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE approvals VALIDATE CONSTRAINT approvals_decided_channel_check;
ALTER TABLE paired_audit.decisions VALIDATE CONSTRAINT decisions_channel_check;
COMMIT;
