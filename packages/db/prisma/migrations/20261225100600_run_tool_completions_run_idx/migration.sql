-- GUV-05. Every deleted run looks for its tool completions; the primary key begins with the tenant.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS run_tool_completions_run_id_idx
  ON run_tool_completions(run_id);
