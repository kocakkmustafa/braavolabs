SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- BRA-094: per-user token version for bulk session revocation. ADDITIVE ONLY: one nullable column, no default,
-- no backfill (NULL is read as 0). Passes the deploy gate generic rule (nullable ADD COLUMN).
-- Per-user revocation count, incremented only on session invalidation. Even
-- one revocation per second for one user would take 68 years to exhaust INT.
-- Keep Prisma Int and the numeric JWT claim exact in JavaScript.
-- squawk-ignore prefer-bigint-over-int
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER;
