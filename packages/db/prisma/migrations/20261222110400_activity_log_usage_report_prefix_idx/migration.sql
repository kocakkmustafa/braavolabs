-- Schema batch 4 (EK2-02 d): the matching audit rows by resource id prefix. Partial,
-- so it holds usage report rows only. Migration only: Prisma cannot model it.
-- Standalone concurrent builds cannot include SET. Bound timeouts at session level.
-- A failed build leaves an INVALID index that IF NOT EXISTS would accept: before a
-- retry, DROP INDEX CONCURRENTLY it (docs/runbooks/deploy-rollback.md).
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS "activity_log_usage_report_prefix_idx"
  ON "activity_log" ("tenant_id", "resource_id" text_pattern_ops)
  WHERE "action" = 'usage.report.record';
