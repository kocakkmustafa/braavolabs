import type { Prisma } from "@prisma/client";
import { sharedWithRole } from "@ai-company-os/memory";
import { AppError } from "../../middleware/error";

import { getToolCallContext } from "../../lib/tool-call-context";
import { currentTenantContext, currentTenantId, runWithTenant } from "../../lib/tenant-context";
import { tenantTx } from "../../lib/db";

type Actor = { tenantId: string; userId: string };

// A tenant role alone never proves membership. Serialize against removal and
// demotion through the final read/write. Do not keep locks over provider IO.
export async function lockMember(tx: Prisma.TransactionClient, actor: Actor, companyId: string) {
  return (await lockMembership(tx, actor, companyId)).role;
}

// Materialize the lock-taking query before sampling DB time. A timestamp
// evaluated in its target list could predate a wait on a concurrent change.
export async function lockMembership(
  tx: Prisma.TransactionClient, actor: Actor, companyId: string,
  runId?: string, mode: "decision" | "tool" | "handoff" = "decision",
  tool?: string,
) {
  const ctx = getToolCallContext();
  if (mode === "tool" && (!tool || !runId || !ctx?.runStepId || ctx.runId !== runId ||
      ctx.companyId !== companyId || ctx.tenantId !== actor.tenantId)) {
    throw new AppError(404, "Memory item not found");
  }
  const [member] = await tx.$queryRaw<Array<{
    role: "MEMBER" | "OWNER"; membershipId: string; tenantRole: string; authorityVersion: string; now: Date;
  }>>`
    WITH locked AS MATERIALIZED (
      SELECT m.role, m.id AS "membershipId", u.role AS "tenantRole",
             concat_ws(':', u.xmin::text, m.xmin::text, c.xmin::text) AS "authorityVersion"
      FROM company_members m
      JOIN companies c ON c.id = m.company_id AND c.tenant_id = m.tenant_id
      JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
      WHERE m.tenant_id = ${actor.tenantId} AND m.company_id = ${companyId}
        AND m.user_id = ${actor.userId} AND m.role IN ('MEMBER', 'OWNER')
        AND (${runId ?? null}::text IS NULL OR EXISTS (
          SELECT 1 FROM runs r JOIN pipelines p ON p.id = r.pipeline_id
          JOIN mcp_run_actors i ON i.run_id = r.id AND i.tenant_id = r.tenant_id
          WHERE i.user_id = m.user_id AND r.trigger = 'manual'
            AND r.id = ${runId ?? null}::text AND r.tenant_id = m.tenant_id
            AND r.workspace_id = m.company_id AND p.company_id = m.company_id
            AND r.owner_user_id = m.user_id AND r.status NOT IN ('COMPLETED', 'CANCELLED')
            AND (${mode}::text <> 'tool' OR (r.status = 'RUNNING' AND EXISTS (
              SELECT 1 FROM run_steps s JOIN agents a ON a.id = s.agent_id
              WHERE s.id = ${ctx?.runStepId ?? null}::text AND s.run_id = r.id
                AND s.status = 'RUNNING' AND a.company_id = m.company_id
                AND jsonb_typeof(a.tools) = 'array' AND a.tools @> jsonb_build_array(${tool ?? null}::text)
              FOR SHARE OF s, a
            )))
          FOR SHARE OF r, p
        ))
      FOR SHARE OF c, m, u
    ) SELECT locked.*, clock_timestamp() AS now FROM locked`;
  if (!member) throw new AppError(404, "Memory item not found");
  return member;
}

// Manual consolidation spans the tenant. Only a tenant administrator who
// owns every company in the same repeatable-read snapshot may initiate it.
export async function lockConsolidation(tx: Prisma.TransactionClient, actor: Actor) {
  const [allowed] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT u.id FROM users u WHERE u.id = ${actor.userId} AND u.tenant_id = ${actor.tenantId}
      AND u.role IN ('ADMIN','OWNER')
      AND NOT EXISTS (
        SELECT 1 FROM companies c WHERE c.tenant_id = u.tenant_id AND NOT EXISTS (
          SELECT 1 FROM company_members m WHERE m.company_id = c.id AND m.user_id = u.id
            AND m.tenant_id = u.tenant_id AND m.role = 'OWNER' FOR SHARE
        )
      ) FOR SHARE OF u`;
  if (!allowed) throw new AppError(403, "Consolidation unavailable");
}

// Never accept an account or agent from tool arguments. #654 records the
// initiator at INSERT. Recheck that same identity under the membership lock.
// `share` is everything the agent of this step may read: every query of `work` on memory items spreads it, and a condition
// of its own never uses the key AND.
export type MemoryShare = { companyId: string; company: { tenantId: string }; AND: ReturnType<typeof sharedWithRole> };
export function withMemoryTool<T>(
  companyId: string, tool: "recall_memory" | "knowledge_base_search" | "consolidate_memories",
  work: (tx: Prisma.TransactionClient, tenantId: string, share: MemoryShare, canReview: boolean) => Promise<T>,
): Promise<T> {
  const ctx = getToolCallContext();
  const denied = new AppError(404, "Memory item not found");
  if (!ctx?.runId || !ctx.runStepId || !ctx.tenantId || companyId !== ctx.companyId) throw denied;
  const { tenantId, runId, runStepId } = ctx;
  const execute = () => tenantTx(async tx => {
    if (currentTenantId() !== tenantId) throw denied;
    const actor = await tx.mcpRunActor.findFirst({ where: { tenantId, runId }, select: { userId: true } });
    if (!actor?.userId) throw denied;
    const member = await lockMembership(tx, { tenantId, userId: actor.userId }, companyId, runId, "tool", tool);
    const canReview = member.role === "OWNER" && ["ADMIN", "OWNER"].includes(member.tenantRole);
    if (tool === "consolidate_memories" && !canReview) throw denied;
    // The step and its agent are locked since lockMembership: the role stays what it is while `work` reads.
    const step = await tx.runStep.findFirst({
      where: { id: runStepId, runId, agent: { companyId, company: { tenantId } } }, select: { agent: { select: { role: true } } },
    });
    if (!step?.agent) throw denied;
    return work(tx, tenantId, { companyId, company: { tenantId }, AND: sharedWithRole(step.agent.role) }, canReview);
  });
  const context = currentTenantContext();
  return context?.kind === "system" && context.reason === "worker:pipeline-runs"
    ? runWithTenant(tenantId, execute) : execute();
}
