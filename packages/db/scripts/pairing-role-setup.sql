-- Provision separately, once, as the DB administrator. Never reuse an
-- existing login or its grants. No password or login until provisioned.
BEGIN;
CREATE ROLE aicos_pairing NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO aicos_pairing;
GRANT SELECT (id, tenant_id, email_verified_at, password_hash, role), UPDATE (updated_at) ON users TO aicos_pairing;
GRANT INSERT (id,tenant_id,actor,action,resource,resource_id,details,created_at), SELECT (id) ON activity_log TO aicos_pairing;
GRANT SELECT, INSERT ON pairing_sessions, pairing_intents, pairing_receipts, device_credentials, pairing_challenges TO aicos_pairing;
GRANT UPDATE (revoked_at) ON pairing_sessions TO aicos_pairing;
GRANT UPDATE (consumed_at) ON pairing_receipts, pairing_challenges TO aicos_pairing;
GRANT UPDATE (proven_at, reviewed_at, decision, receipt_id, authorized_at, valid_until, claimed_at) ON pairing_intents TO aicos_pairing;
GRANT UPDATE (enrolled_at, revoked_at) ON device_credentials TO aicos_pairing;
COMMIT;
