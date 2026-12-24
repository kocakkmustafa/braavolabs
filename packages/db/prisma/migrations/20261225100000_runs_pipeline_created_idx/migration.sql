-- GUV-05. Counts and sums of a company's runs since a date (dashboard, forecast, agent reports) and the failure streak of a schedule.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_pipeline_id_created_at_idx
  ON runs(pipeline_id, created_at DESC);
