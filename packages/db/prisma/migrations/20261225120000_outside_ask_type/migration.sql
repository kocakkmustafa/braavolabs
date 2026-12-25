SET lock_timeout = '5s';
SET statement_timeout = '60s';

-- OTO-02: an approval a program outside asks for. Additive; nothing writes it while OUTSIDE_APPROVAL_ASKS is off.
-- The new value is not used in this migration: it can only be used once this transaction has ended.
ALTER TYPE "ApprovalType" ADD VALUE IF NOT EXISTS 'OUTSIDE_ASK' AFTER 'SANDBOX_ESCAPE';
