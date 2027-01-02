-- KOD-07. Drafts that still hold words: the hourly clean-up looks for them in every tenant, and nearly every draft holds none.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- Way back: DROP INDEX CONCURRENTLY artifact_drafts_left_words_idx; no data and no code depends on it.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS artifact_drafts_left_words_idx
  ON artifact_drafts(tenant_id, user_id) WHERE words IS NOT NULL;
