-- Spend records are append-only in the database itself, for every role that writes through SQL.
--
-- Already held by triggers of earlier migrations: spend_holds, spend_session_holds (one step from open to closed),
-- usage_reports (never changed), tenant_connector_spend and the fence. This file adds
--   activity_log     rows whose action is a spend record (list in the WHEN clauses below): no UPDATE, neither of such a row
--                    nor into one. No DELETE while the tenant exists. INSERT is free: a correction is a new row.
--   run_model_costs  no DELETE while the run exists. The amount may still grow, as before (guard_run_model_cost).
--   TRUNCATE         refused on every table that holds spend records. The runtime role has no right to it anyway.
-- Lawful deletion: account deletion, closing a workspace and the re-application of an erasure after a restore all delete the
-- tenant; its rows go with it (retain_ledger_row() lets a row go once its tenant is gone in the same transaction), and the
-- costs per model go with their run. Nothing ages out by time today; a retention rule for spend records needs its own migration.
--
-- Locks: SHARE ROW EXCLUSIVE on one table at a time, for a moment: writers wait, readers do not. No row is read or rewritten.
-- Every statement can be run again. Way back, as the owner: DROP TRIGGER for the names below, then
-- DROP FUNCTION public.refuse_spend_change().
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE OR REPLACE FUNCTION refuse_spend_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'spend records are append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;
REVOKE ALL ON FUNCTION refuse_spend_change() FROM PUBLIC;
COMMIT;

BEGIN;
CREATE OR REPLACE TRIGGER spend_record_no_update BEFORE UPDATE ON activity_log FOR EACH ROW
  WHEN (OLD.action ~ '^(tool\.spend|model\.(spend|hold|cost|receipt|endpoint\.call)|session\.(hold|call\.cost-unknown)|usage\.report|run_step\.lost_claim|mcp\.cost|budget\.(session\.)?overrun)(\.|$)'
     OR NEW.action ~ '^(tool\.spend|model\.(spend|hold|cost|receipt|endpoint\.call)|session\.(hold|call\.cost-unknown)|usage\.report|run_step\.lost_claim|mcp\.cost|budget\.(session\.)?overrun)(\.|$)')
  EXECUTE FUNCTION refuse_spend_change();
CREATE OR REPLACE TRIGGER spend_record_retained BEFORE DELETE ON activity_log FOR EACH ROW
  WHEN (OLD.action ~ '^(tool\.spend|model\.(spend|hold|cost|receipt|endpoint\.call)|session\.(hold|call\.cost-unknown)|usage\.report|run_step\.lost_claim|mcp\.cost|budget\.(session\.)?overrun)(\.|$)')
  EXECUTE FUNCTION retain_ledger_row();
CREATE OR REPLACE TRIGGER spend_record_no_truncate BEFORE TRUNCATE ON activity_log
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_spend_change();
COMMIT;

BEGIN;
CREATE OR REPLACE TRIGGER retain_run_model_cost BEFORE DELETE ON run_model_costs
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('runs', 'run_id');
CREATE OR REPLACE TRIGGER spend_record_no_truncate BEFORE TRUNCATE ON run_model_costs
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_spend_change();
COMMIT;
BEGIN;
CREATE OR REPLACE TRIGGER spend_record_no_truncate BEFORE TRUNCATE ON spend_holds
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_spend_change();
COMMIT;
BEGIN;
CREATE OR REPLACE TRIGGER spend_record_no_truncate BEFORE TRUNCATE ON spend_session_holds
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_spend_change();
COMMIT;
BEGIN;
CREATE OR REPLACE TRIGGER spend_record_no_truncate BEFORE TRUNCATE ON usage_reports
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_spend_change();
COMMIT;
BEGIN;
CREATE OR REPLACE TRIGGER spend_record_no_truncate BEFORE TRUNCATE ON tenant_connector_spend
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_spend_change();
COMMIT;
