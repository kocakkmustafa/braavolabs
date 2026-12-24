-- GUV-05. The ten memory items an agent gets with every step: approved, last used first, newest first.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS memory_items_company_id_status_last_used_at_created_at_idx
  ON memory_items(company_id, status, last_used_at DESC, created_at DESC);
