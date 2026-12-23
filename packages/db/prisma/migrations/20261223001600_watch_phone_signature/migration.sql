-- Schema batch 5 (MOB-12 part 1). Additive: a place for the phone's signature over a Watch
-- enrollment. What is signed is not defined yet, so nothing writes or trusts it. NULL =
-- enrolled without proof. guard_watch_credential refuses every later change of it.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE watch_credentials ADD COLUMN phone_signature TEXT;
ALTER TABLE watch_credentials ADD CONSTRAINT watch_credentials_phone_signature_check
  CHECK (phone_signature ~ '^[A-Za-z0-9_-]{86}$') NOT VALID;
COMMIT;
