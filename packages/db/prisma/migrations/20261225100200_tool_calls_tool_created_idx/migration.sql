-- GUV-05. The per-minute limit counts the calls of one tool in the last minute before each limited call.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS tool_calls_tool_name_created_at_idx
  ON tool_calls(tool_name, created_at);
