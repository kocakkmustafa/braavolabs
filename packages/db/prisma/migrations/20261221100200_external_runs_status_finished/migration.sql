-- Schema batch 2 (OTO-01 request 1): last success / last failure per connection.
-- Standalone concurrent builds cannot include SET. Bound timeouts at session level.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS "external_runs_connection_id_status_finished_at_idx"
  ON "external_runs" ("connection_id", "status", "finished_at" DESC);
