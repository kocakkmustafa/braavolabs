-- GUV-05. Reports of a skill version: counted on the page of the skill, closed by a reviewer, looked for by a deleted version.
-- Alone in its file: a concurrent build cannot run in a transaction, and it blocks no write.
-- A failed build leaves an INVALID index: see packages/db/docs/indexes-2026-12.md before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS skill_reports_version_id_idx
  ON skill_reports(version_id);
