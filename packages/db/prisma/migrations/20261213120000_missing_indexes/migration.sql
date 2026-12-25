-- Migration: missing_indexes
--
-- Additive only: CREATE INDEX IF NOT EXISTS, nothing is dropped or rewritten, no
-- data changes. Safe to apply while the previous API version runs; the indexes
-- are simply unused by it until the planner picks them up. Re-running is a no-op.
-- Identifiers are unquoted lower-case on purpose: the deploy gate's generic
-- eligibility rule (scripts/deploy-platform.sh) only admits that form, and no
-- other statement (SET / RESET included) may appear in this file.
--
-- Two groups
--   1. Foreign-key columns with no index of their own. A DELETE/UPDATE on the
--      parent (and every cascade) scans the child table without one:
--      run_steps.agent_id, approvals.decided_by, memory_edges.to_id,
--      tenant_connectors.connector_id, media_assets.company_id,
--      handoff_ledger.run_step_id, skill_reports.version_id
--   2. Composite indexes for queries that were measured (EXPLAIN on 60k runs /
--      240k steps / 300k tool calls, before and after): per-pipeline run counts,
--      per-agent step counts, per-tool rate-limit windows, agent memory context,
--      pending-run sweeper. Candidates that showed no gain were left out.
--
-- Locking: CREATE INDEX takes a SHARE lock on the table, blocking writes (not
-- reads). Prisma applies the whole migration in one implicit transaction, so each
-- lock is held until ALL the indexes below are built (not per table). CONCURRENTLY
-- is not possible here. For a large table, build the same index by hand with
-- CREATE INDEX CONCURRENTLY first (same name) and this migration then skips it;
-- an interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS
-- also skips silently, so after any manual pre-build check pg_index.indisvalid is
-- true for it (drop and rebuild it otherwise). If a long transaction is open, CREATE INDEX waits in the
-- lock queue and holds back the writes queued behind it; there is no timeout, so
-- apply the release at low traffic. Rollback: DROP INDEX IF EXISTS for each name below.

-- runs: dashboard / inbox lists per pipeline, newest first; sweeper by status + age
CREATE INDEX IF NOT EXISTS runs_pipeline_id_created_at_idx ON runs(pipeline_id, created_at DESC);
CREATE INDEX IF NOT EXISTS runs_status_created_at_idx ON runs(status, created_at);

-- run_steps: per-agent dashboard counts; FK agent_id
CREATE INDEX IF NOT EXISTS run_steps_agent_id_created_at_idx ON run_steps(agent_id, created_at);

-- tool_calls: per-tool rate-limit window counts
CREATE INDEX IF NOT EXISTS tool_calls_tool_name_created_at_idx ON tool_calls(tool_name, created_at);

-- approvals: FK decided_by
CREATE INDEX IF NOT EXISTS approvals_decided_by_idx ON approvals(decided_by);

-- memory_items: agent context (approved, most recently used first)
CREATE INDEX IF NOT EXISTS memory_items_company_id_status_last_used_at_idx ON memory_items(company_id, status, last_used_at DESC);

-- remaining foreign keys
CREATE INDEX IF NOT EXISTS tenant_connectors_connector_id_idx ON tenant_connectors(connector_id);
CREATE INDEX IF NOT EXISTS memory_edges_to_id_idx ON memory_edges(to_id);
CREATE INDEX IF NOT EXISTS media_assets_company_id_idx ON media_assets(company_id);
CREATE INDEX IF NOT EXISTS handoff_ledger_run_step_id_idx ON handoff_ledger(run_step_id);
CREATE INDEX IF NOT EXISTS skill_reports_version_id_idx ON skill_reports(version_id);
