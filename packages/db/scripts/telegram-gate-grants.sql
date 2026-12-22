-- AJS-10 c / ENT-05 (schema batch 4): lets the pairing executor run a whole telegramGate decision
-- in one transaction. Run as owner after pairing-role-setup.sql and paired-delivery-grants.sql,
-- and only with an API whose pairing-bootstrap.ts allows these privileges: an older one refuses
-- to start with them. UPDATE on revoked_at is there only because FOR SHARE needs UPDATE on some
-- column. No INSERT or DELETE, and nothing on telegram_job_consents. The telegram_lookup policy
-- (20261222100400) excludes this role, so it reads its bound tenant only.
-- Undo, before rolling the API back to a version without them:
--   REVOKE SELECT, UPDATE (revoked_at) ON telegram_links FROM aicos_pairing;
--   REVOKE SELECT, UPDATE (consumed_at, outcome) ON telegram_updates FROM aicos_pairing;
BEGIN;
GRANT SELECT, UPDATE (revoked_at) ON telegram_links TO aicos_pairing;
GRANT SELECT, UPDATE (consumed_at, outcome) ON telegram_updates TO aicos_pairing;
COMMIT;
