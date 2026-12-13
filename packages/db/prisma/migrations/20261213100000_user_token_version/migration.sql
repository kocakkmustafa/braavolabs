-- BRA-094: per-user token version for bulk session revocation. ADDITIVE ONLY: one nullable column, no default,
-- no backfill (NULL is read as 0). Passes the deploy gate generic rule (nullable ADD COLUMN).
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER;
