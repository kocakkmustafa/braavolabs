-- Schema batch 5 (OTO-06). One open session, so one person, per schedule. Alone in its file: a
-- concurrent build cannot run in a transaction. A failed build leaves an INVALID index: drop
-- it before the retry. Must exist before any code opens a schedule's session.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS work_sessions_live_schedule
  ON work_sessions(schedule_pipeline_id) WHERE schedule_pipeline_id IS NOT NULL AND NOT closed;
