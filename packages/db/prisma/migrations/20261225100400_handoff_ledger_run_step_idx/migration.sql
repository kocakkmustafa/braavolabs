-- GUV-05. Every deleted run step looks for its hand-overs.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS handoff_ledger_run_step_id_idx
  ON handoff_ledger(run_step_id);
