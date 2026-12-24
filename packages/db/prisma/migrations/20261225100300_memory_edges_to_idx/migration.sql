-- GUV-05. Incoming edges of a memory item; every deleted item looks for them.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS memory_edges_to_id_idx
  ON memory_edges(to_id);
