-- Schema batch 5 (OTO-06). Closed sessions stay, so deleting a pipeline must find all sessions of
-- its schedule without reading the whole table. Alone in its file: a concurrent build cannot run
-- in a transaction. A failed build leaves an INVALID index: drop it before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS work_sessions_schedule_pipeline_id_idx
  ON work_sessions(schedule_pipeline_id) WHERE schedule_pipeline_id IS NOT NULL;
