SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- BRA-118 (M-22): TOTP second factor + single-use recovery codes.
-- Additive only: two new tables. No existing table, column or row
-- is touched; nothing is dropped, rewritten or backfilled. Nothing reads these tables
-- until a user enrols, so applying this migration changes no behaviour.
-- Written in the form the deploy gate's generic rule admits (CREATE TABLE IF NOT EXISTS,
-- unquoted names, CREATE INDEX IF NOT EXISTS); constraint names equal the ones Prisma
-- derives (user_mfa_pkey, user_mfa_user_id_fkey, mfa_recovery_codes_pkey,
-- mfa_recovery_codes_user_id_fkey, mfa_recovery_codes_user_id_code_hash_key), so
-- `prisma migrate diff` stays clean. Both tables are user-owned and deliberately have
-- NO tenant_id column (the tenant is reached through users); isolation is by user_id,
-- which is globally unique and cascades from users. They are therefore on the documented
-- list of tables without RLS (packages/db/tests/rls/00_catalog.test.sql).

CREATE TABLE IF NOT EXISTS user_mfa (
    user_id TEXT NOT NULL PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE ON UPDATE NO ACTION,
    secret_enc TEXT NOT NULL,
    enabled_at TIMESTAMPTZ(3),
    last_step BIGINT,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ(3) NOT NULL
);

CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
    id TEXT NOT NULL PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE ON UPDATE NO ACTION,
    code_hash TEXT NOT NULL,
    used_at TIMESTAMPTZ(3),
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, code_hash)
);

