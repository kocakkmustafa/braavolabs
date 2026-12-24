-- GUV-03: one owner per run (modules/run/run-owner.ts, switch RUN_SINGLE_OWNER, default off).
-- Additive: constant defaults and nullable columns, no row is rewritten, no index, no backfill.
-- owner_fence 0 = no worker ever took the run under the switch. Such a run is never swept.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
ALTER TABLE runs
  ADD COLUMN owner_fence integer NOT NULL DEFAULT 0,
  ADD COLUMN owner_until timestamptz(3),
  ADD COLUMN owner_sweeps integer NOT NULL DEFAULT 0;
ALTER TABLE run_steps ADD COLUMN outside_action_at timestamptz(3);
