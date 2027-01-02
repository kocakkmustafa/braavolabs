-- The time zone of one schedule, and the last planned start it missed while the server could not start it (OTO-04). Additive: two
-- columns that start empty and have no default, so no table is rewritten. Empty zone = the zone of the server (SCHEDULER_TZ), as before.
-- An older server never names them. A new zone is an edit of the schedule, so it joins the columns that start its policy anew; the mark
-- is none and stays out. The tenant policy of the table covers both columns.
-- Way back, as the owner: create the trigger again as in 20261218091000_schedule_policy, then DROP both columns; every schedule then
-- runs in the zone of the server once the API has started again.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE pipelines ADD COLUMN schedule_time_zone TEXT,
  ADD COLUMN schedule_missed_at TIMESTAMPTZ(3);
CREATE OR REPLACE TRIGGER reset_schedule_policy AFTER UPDATE OF company_id, name, description, trigger,
  pipeline_type, manager_agent_id, max_delegation_depth, schedule, steps, config, enabled, schedule_time_zone
  ON pipelines FOR EACH ROW EXECUTE FUNCTION reset_schedule_policy();
COMMIT;
