-- EK1-06 (migration 20261223002600): lets the pairing executor enroll the lasting key of a phone
-- and end the one it replaces. Run as owner after pairing-role-setup.sql, and only with an API
-- whose pairing-bootstrap.ts allows these privileges: an older one refuses to start with them.
-- The runtime role needs nothing here (default privileges); the policy lets it read and revoke only.
-- Undo, before rolling the API back to a version without them:
--   REVOKE ALL ON phone_installations FROM aicos_pairing;
BEGIN;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON phone_installations TO aicos_pairing;
COMMIT;
