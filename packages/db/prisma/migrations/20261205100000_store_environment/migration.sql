-- BRA-253: store environment of a mobile purchase (production | sandbox | test | other). ADDITIVE ONLY:
-- two nullable columns, no default, no backfill. Existing rows stay NULL = "environment unknown" and are
-- never guessed; no row is deleted or changed. The environment is a MARK only: it does not change any plan.
-- Written to pass the deploy gate's GENERIC rule (scripts/deploy-platform.sh migration_is_eligible): unquoted
-- identifiers and nullable ADD COLUMN statements only. A database CHECK on the four words is NOT in this file:
-- the generic rule rejects constraints on existing tables (EXIT 68). The dictionary is enforced in code
-- (packages/api/src/modules/billing/store-environment.ts, typed) and pinned by tests; the CHECK is a follow-up
-- under a reviewed delta if wanted.
-- Rollback: deploy the previous image; the columns stay and old code ignores them. Dropping them would delete
-- data and needs the founder's word, so no down step is written.
-- Not applied to any database by this change.

ALTER TABLE mobile_subscriptions ADD COLUMN store_environment TEXT;

ALTER TABLE entitlement_events ADD COLUMN store_environment TEXT;
