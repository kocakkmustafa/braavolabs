-- GUV-02: the number a session is issued under. Raising it ends every session of the person.
-- 32 bits are enough: it goes up by one for a sign-out, a new password or a closed account, all of them limited in
-- number. One every second would take 68 years.
SET lock_timeout = '5s';
SET statement_timeout = '60s';
BEGIN;
-- A plain constant default: no table rewrite, every existing row reads 0.
-- squawk-ignore prefer-bigint-over-int
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 0;
COMMIT;
