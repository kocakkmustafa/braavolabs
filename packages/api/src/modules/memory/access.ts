import type { Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";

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
) {
  const [member] = await tx.$queryRaw<Array<{
    role: "MEMBER" | "OWNER"; membershipId: string; tenantRole: string; now: Date;
  }>>`
    WITH locked AS MATERIALIZED (
      SELECT m.role, m.id AS "membershipId", u.role AS "tenantRole"
      FROM company_members m
      JOIN companies c ON c.id = m.company_id AND c.tenant_id = m.tenant_id
      JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
      WHERE m.tenant_id = ${actor.tenantId} AND m.company_id = ${companyId}
        AND m.user_id = ${actor.userId} AND m.role IN ('MEMBER', 'OWNER')
        AND (${runId ?? null}::text IS NULL OR EXISTS (
          SELECT 1 FROM runs r JOIN pipelines p ON p.id = r.pipeline_id
          WHERE r.id = ${runId ?? null}::text AND r.tenant_id = m.tenant_id
            AND r.workspace_id = m.company_id AND p.company_id = m.company_id
            AND r.owner_user_id = m.user_id AND r.status NOT IN ('COMPLETED', 'CANCELLED')
            AND (${mode}::text <> 'tool' OR r.status = 'RUNNING')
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
