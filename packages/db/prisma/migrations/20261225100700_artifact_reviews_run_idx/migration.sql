-- GUV-05. Every deleted run looks for its reviews; the older index begins with the tenant.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS artifact_reviews_run_id_idx
  ON artifact_reviews(run_id);
