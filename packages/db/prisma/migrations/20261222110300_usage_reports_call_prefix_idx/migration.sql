-- Schema batch 4 (EK2-02 d): one daemon's usage reports by call id prefix inside a
-- tenant (goal-budget-check.ts). With a non-C collation the primary key serves only
-- the tenant part of LIKE 'prefix%'. Migration only: Prisma cannot model the
-- operator class. The predicate is always true (the column is NOT NULL) and LIKE
-- implies it, so the planner uses the index for every prefix. It is there because
-- Prisma skips partial indexes: without it the CI drift check sees this index as drift.
-- Standalone concurrent builds cannot include SET. Bound timeouts at session level.
-- A failed build leaves an INVALID index that IF NOT EXISTS would accept: before a
-- retry, DROP INDEX CONCURRENTLY it (docs/runbooks/deploy-rollback.md).
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS "usage_reports_tenant_call_prefix_idx"
  ON "usage_reports" ("tenant_id", "call_id" text_pattern_ops)
  WHERE "call_id" IS NOT NULL;
