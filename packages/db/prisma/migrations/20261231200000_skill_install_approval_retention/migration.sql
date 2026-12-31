-- Retention of skill install approvals (ENT-03): a row whose expires_at is more than 30 days past may be deleted.
-- Additive: one new function; the table, its guard trigger, its policy and the two definers of 20261221200000 stay as they are.
-- Applying this file deletes nothing. The API calls the function once a day, only with SKILL_INSTALL_APPROVAL_CLEANUP=true.
-- The runtime role still cannot delete a row itself: guard_skill_install_approval lets only the table owner write, and this
-- definer runs as the owner. It takes no argument, so a caller chooses neither the rows nor the age.
-- The audit rows in activity_log are not touched.
-- EXECUTE for the runtime role: packages/db/scripts/app-role-setup.sql.
-- Way back, as the owner: DROP FUNCTION public.delete_expired_skill_install_approvals().
-- migration-safety: data-loss-approved the owner decided the 30 days; rows go only when the function is called
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- One batch of at most 1000 rows; returns how many it deleted, so fewer than 1000 means that nothing is left for now.
-- The age is counted on the database clock, in hours: 30 days there is no matter of the session's time zone. A row that another
-- transaction holds (a second server, the removal of its tenant or user) is left to that one.
CREATE FUNCTION public.delete_expired_skill_install_approvals()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_before timestamptz := clock_timestamp() - interval '720 hours';
  v_deleted integer;
BEGIN
  WITH expired AS MATERIALIZED (
    SELECT a.id FROM public.skill_install_approvals a
     WHERE a.expires_at < v_before
     LIMIT 1000 FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.skill_install_approvals a USING expired e WHERE a.id = e.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
REVOKE ALL ON FUNCTION public.delete_expired_skill_install_approvals() FROM PUBLIC;
COMMIT;
