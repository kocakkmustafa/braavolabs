import { Prisma } from "@prisma/client";
import { tenantTx } from "./db";

type Actor = { tenantId: string; userId: string };
type Options = { limit: number; offset?: number; excludeSuffixes?: readonly string[]; kind?: "risk" | "governance" };

// ActivityLog has a polymorphic resourceId. Resolve ownership before pagination
// and counting. Unresolvable team resources (including deleted rows) stay private.
export function memberActivity({ tenantId, userId }: Actor, options: Options) {
  const action = options.kind === "governance" ? Prisma.sql`AND l.action LIKE 'governance.%'`
    : options.kind === "risk" ? Prisma.sql`AND l.action IN (
        'governance.hard_stop','governance.loop_stop','governance.cost_anomaly_stop',
        'governance.spam_stop','governance.brand_violation_stop','run.failed','run.stop')`
    : options.excludeSuffixes?.length ? Prisma.sql`AND NOT (l.action LIKE ANY(ARRAY[${Prisma.join(options.excludeSuffixes.map(s => "%" + s))}]))`
    : Prisma.empty;
  return tenantTx(async tx => {
    const [page] = await tx.$queryRaw<Array<{ ids: string[]; total: bigint }>>`
      WITH teams AS (
        SELECT m.company_id AS id FROM company_members m JOIN companies c ON c.id = m.company_id
        WHERE m.tenant_id = ${tenantId} AND c.tenant_id = ${tenantId} AND m.user_id = ${userId}
      ), visible AS (
        SELECT l.id, l.created_at FROM activity_log l
        WHERE l.tenant_id = ${tenantId} ${action} AND (
          l.resource IN ('tenant','tenant_connector','tenant_repository','ai_config','oidc_connection','mobile_subscription')
          OR (l.resource = 'user' AND l.resource_id = ${userId})
          OR (l.resource = 'external_connection' AND EXISTS (
            SELECT 1 FROM external_connections e WHERE e.id = l.resource_id AND e.tenant_id = l.tenant_id
            AND (e.company_id IS NULL OR e.company_id IN (SELECT id FROM teams))))
          OR CASE l.resource
            WHEN 'company' THEN l.resource_id
            WHEN 'pipeline' THEN (SELECT company_id FROM pipelines WHERE id = l.resource_id)
            WHEN 'run' THEN (SELECT p.company_id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id WHERE r.id = l.resource_id)
            WHEN 'run_step' THEN (SELECT p.company_id FROM run_steps s JOIN runs r ON r.id = s.run_id JOIN pipelines p ON p.id = r.pipeline_id WHERE s.id = l.resource_id)
            WHEN 'approval' THEN (SELECT p.company_id FROM approvals a JOIN runs r ON r.id = a.run_id JOIN pipelines p ON p.id = r.pipeline_id WHERE a.id = l.resource_id)
            WHEN 'agent' THEN (SELECT company_id FROM agents WHERE id = l.resource_id)
            WHEN 'draft' THEN (SELECT company_id FROM drafts WHERE id = l.resource_id)
            WHEN 'integration' THEN (SELECT company_id FROM integrations WHERE id = l.resource_id)
            WHEN 'contact' THEN (SELECT company_id FROM contacts WHERE id = l.resource_id)
            WHEN 'memory' THEN (SELECT company_id FROM memory_items WHERE id = l.resource_id)
            WHEN 'voice_agent' THEN (SELECT company_id FROM voice_agents WHERE id = l.resource_id)
            WHEN 'ab_test' THEN (SELECT company_id FROM ab_tests WHERE id = l.resource_id)
            WHEN 'outreach_sequence' THEN (SELECT company_id FROM outreach_sequences WHERE id = l.resource_id)
            WHEN 'outreach_enrollment' THEN (SELECT s.company_id FROM outreach_enrollments e JOIN outreach_sequences s ON s.id = e.sequence_id WHERE e.id = l.resource_id)
          END IN (SELECT id FROM teams)
        )
      )
      SELECT ARRAY(SELECT id FROM visible ORDER BY created_at DESC, id DESC LIMIT ${options.limit} OFFSET ${options.offset ?? 0}) AS ids,
        (SELECT count(*) FROM visible) AS total
    `;
    const logs = await tx.activityLog.findMany({
      where: { tenantId, id: { in: page.ids } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return { logs, total: Number(page.total) };
  });
}
