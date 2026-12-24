-- GUV-05. Steps per agent since a date (agent dashboard); deleting an agent has to find its steps.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS run_steps_agent_id_created_at_idx
  ON run_steps(agent_id, created_at);
