-- BRA-118 (M-22): TOTP second factor + single-use recovery codes.
-- Additive only: two new tables and their indexes. No existing table, column or row
-- is touched; nothing is dropped, rewritten or backfilled. Nothing reads these tables
-- until a user enrols, so applying this migration changes no behaviour.
-- Written in the form the deploy gate's generic rule admits (CREATE TABLE IF NOT EXISTS,
-- unquoted names, CREATE INDEX IF NOT EXISTS); constraint names equal the ones Prisma
-- derives (user_mfa_pkey, user_mfa_user_id_fkey, mfa_recovery_codes_pkey,
-- mfa_recovery_codes_user_id_fkey, mfa_recovery_codes_user_id_code_hash_key), so
-- `prisma migrate diff` stays clean. Tenant RLS policies are not added here (same
-- state as the tables listed in BRA-174); isolation is by user_id in the application.

CREATE TABLE IF NOT EXISTS user_mfa (
    user_id TEXT NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE ON UPDATE NO ACTION,
    tenant_id TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    enabled_at TIMESTAMP(3),
    last_step BIGINT,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP(3) NOT NULL
);

CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
    id TEXT NOT NULL PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE ON UPDATE NO ACTION,
    tenant_id TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    used_at TIMESTAMP(3),
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, code_hash)
);

CREATE INDEX IF NOT EXISTS user_mfa_tenant_id_idx ON user_mfa (tenant_id);

CREATE INDEX IF NOT EXISTS mfa_recovery_codes_tenant_id_idx ON mfa_recovery_codes (tenant_id);
