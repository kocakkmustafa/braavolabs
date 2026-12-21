-- MOB-12 (schema batch 2, migration 20261221100300): Watch enrolment, grant issue and revocation
-- by the pairing executor. Run after pairing-role-setup.sql and paired-delivery-grants.sql.
--
-- Run with the pairing grants (CI pairing provisioning step; deploy: see
-- packages/api/src/modules/approval/paired-audit.md "Watch decisions"). pairing-bootstrap.ts
-- allows exactly these privileges on the three Watch tables (UPDATE on revoked_at only, no
-- write on watch_decisions). consume_watch_grant itself is granted in paired-delivery-grants.sql.
BEGIN;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON watch_credentials, watch_decision_grants TO aicos_pairing;
GRANT SELECT ON watch_decisions TO aicos_pairing;
COMMIT;
