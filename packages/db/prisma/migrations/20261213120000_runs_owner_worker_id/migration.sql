SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- YENI-49 / BRA-211b: run ownership. The worker that executes a RUNNING run writes its own id here and keeps
-- `heartbeat_at` fresh; a second job for the same run exits when the owner's heartbeat is fresh, and a run whose
-- owner died is taken over once the heartbeat is stale. Nullable, no default, no index: additive and metadata-only.
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "owner_worker_id" TEXT;
