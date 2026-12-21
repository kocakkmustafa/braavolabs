-- MOB-12 (schema batch 2, migration 20261221100300): Watch enrolment, grant issue and revocation
-- by the pairing executor. Run after pairing-role-setup.sql and paired-delivery-grants.sql.
--
-- NOT run yet, in CI or production: packages/api/src/lib/pairing-bootstrap.ts refuses to start the
-- pairing executor while aicos_pairing holds any table privilege outside its fixed allowlist, and
-- the three Watch tables are not on it. The MOB-12 platform consumer adds them to that allowlist
-- (SELECT/INSERT/UPDATE(revoked_at) on watch_credentials and watch_decision_grants, SELECT only on
-- watch_decisions), wires this file into the CI pairing provisioning step and the deploy runbook,
-- and only then is it run. consume_watch_grant itself is granted in paired-delivery-grants.sql.
BEGIN;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON watch_credentials, watch_decision_grants TO aicos_pairing;
GRANT SELECT ON watch_decisions TO aicos_pairing;
COMMIT;
