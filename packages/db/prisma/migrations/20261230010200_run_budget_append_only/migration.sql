-- The record of a run's admission under its budget (activity_log, action run.budget: the agents it was admitted for) is
-- kept like the spend records: no UPDATE, neither of such a row nor into one, and no DELETE while the tenant exists.
-- The two triggers of 20261228010000_spend_records_append_only again, each with one more name in its list. INSERT stays free,
-- and the rows still go with their tenant.
-- Locks: SHARE ROW EXCLUSIVE on activity_log for a moment: writers wait, readers do not. No row is read or rewritten.
-- Way back, as the owner: the same two statements as they stand in 20261228010000.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE OR REPLACE TRIGGER spend_record_no_update BEFORE UPDATE ON activity_log FOR EACH ROW
  WHEN (OLD.action ~ '^(tool\.spend|model\.(spend|hold|cost|receipt|endpoint\.call)|session\.(hold|call\.cost-unknown)|usage\.report|run_step\.lost_claim|mcp\.cost|budget\.(session\.)?overrun|run\.budget)(\.|$)'
     OR NEW.action ~ '^(tool\.spend|model\.(spend|hold|cost|receipt|endpoint\.call)|session\.(hold|call\.cost-unknown)|usage\.report|run_step\.lost_claim|mcp\.cost|budget\.(session\.)?overrun|run\.budget)(\.|$)')
  EXECUTE FUNCTION refuse_spend_change();
CREATE OR REPLACE TRIGGER spend_record_retained BEFORE DELETE ON activity_log FOR EACH ROW
  WHEN (OLD.action ~ '^(tool\.spend|model\.(spend|hold|cost|receipt|endpoint\.call)|session\.(hold|call\.cost-unknown)|usage\.report|run_step\.lost_claim|mcp\.cost|budget\.(session\.)?overrun|run\.budget)(\.|$)')
  EXECUTE FUNCTION retain_ledger_row();
COMMIT;
