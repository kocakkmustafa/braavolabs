-- Schema batch 4 (OTO-09 b R3, KOD-13): deploy health lookups by tenant, resource
-- and time. Partial, so it holds those two actions only. Migration only: Prisma
-- cannot model it.
-- Standalone concurrent builds cannot include SET. Bound timeouts at session level.
-- A failed build leaves an INVALID index that IF NOT EXISTS would accept: before a
-- retry, DROP INDEX CONCURRENTLY it (docs/runbooks/deploy-rollback.md).
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS "activity_log_deploy_health_idx"
  ON "activity_log" ("tenant_id", "resource_id", "created_at")
  WHERE "action" IN ('deploy_health.merge_record', 'deploy_health.record');
