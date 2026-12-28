-- GUV-05. Approvals a person decided: read by the export of their data and by the deletion of the account.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS approvals_decided_by_idx
  ON approvals(decided_by);
