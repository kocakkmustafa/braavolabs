-- GUV-03: one owner per run (modules/run/run-owner.ts, switch RUN_SINGLE_OWNER, default off).
-- Additive: constant defaults and nullable columns, no row is rewritten, no index, no backfill.
-- owner_fence 0 = no worker ever took the run under the switch. Such a run is never swept.
-- 32 bits are enough: owner_fence goes up by one each time a worker takes this one run, owner_sweeps never passes 3.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE runs
  -- squawk-ignore prefer-bigint-over-int
  ADD COLUMN IF NOT EXISTS owner_fence integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS owner_until timestamptz(3),
  -- squawk-ignore prefer-bigint-over-int
  ADD COLUMN IF NOT EXISTS owner_sweeps integer NOT NULL DEFAULT 0;
ALTER TABLE run_steps ADD COLUMN IF NOT EXISTS outside_action_at timestamptz(3);
COMMIT;
