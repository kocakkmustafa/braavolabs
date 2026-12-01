-- NULL tenant_id backfill for runs and approvals (plan: docs/rls-phase2.md).
--
-- NOT part of any Prisma migration and NOT run by CI against production. A live
-- run needs Orchestration's approval (it writes to production rows; it deletes
-- nothing and rewrites nothing that already has a value). Idempotent: a second
-- run updates 0 rows. Run it in ONE transaction:
--
--   psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f rls-backfill-null-tenant.sql
--
-- `app.system_scope` lets it through the RLS policies once the fail-closed
-- switch is on (the owner role is FORCEd as well). Superusers bypass anyway.
--
-- Preflight (read-only; run first, all counts must make sense):
--   SELECT count(*) FROM runs      WHERE tenant_id IS NULL;
--   SELECT count(*) FROM approvals WHERE tenant_id IS NULL;
--   -- idempotency-key collisions the backfill would create (must return 0 rows):
--   SELECT r.id FROM runs r
--     JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
--     JOIN runs o ON o.tenant_id = c.tenant_id AND o.idempotency_key = r.idempotency_key AND o.id <> r.id
--    WHERE r.tenant_id IS NULL AND r.idempotency_key IS NOT NULL;
--   -- two NULL-tenant runs of the same company sharing a key (must return 0 rows):
--   SELECT c.tenant_id, r.idempotency_key, count(*) FROM runs r
--     JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
--    WHERE r.tenant_id IS NULL AND r.idempotency_key IS NOT NULL
--    GROUP BY c.tenant_id, r.idempotency_key HAVING count(*) > 1;
-- A collision makes the UPDATE fail and the -1 transaction roll back; nothing is
-- half-applied. Post-check: both counts above are 0; then the NOT NULL migration is safe.

SET LOCAL app.system_scope = 'on';

-- runs: the owning tenant is the tenant of the pipeline's company.
UPDATE runs r
   SET tenant_id = c.tenant_id
  FROM pipelines p
  JOIN companies c ON c.id = p.company_id
 WHERE r.pipeline_id = p.id
   AND r.tenant_id IS NULL;

-- approvals: inherit from the run (after the statement above, every run has one).
UPDATE approvals a
   SET tenant_id = r.tenant_id
  FROM runs r
 WHERE a.run_id = r.id
   AND a.tenant_id IS NULL
   AND r.tenant_id IS NOT NULL;
