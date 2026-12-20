import { createHash } from "node:crypto";
import { z } from "zod";
import { tenantTx } from "../../lib/db";

// The only issuer of n8n run authority. Preferences, request fields and model
// arguments never reach it. One RepeatableRead snapshot checks together:
//   user:       the trigger-recorded, immutable manual initiator of the run
//               (mcp_run_actors), still the run owner, still tenant ADMIN/OWNER
//               and still a member of the run's ACTIVE company (user, member
//               and company versions are bound, so a demote/restore burns);
//   run:        manual, live (RUNNING or WAITING_APPROVAL), in that company,
//               with the pinned step belonging to it and to an agent of it;
//   connection: the same enabled N8N row in tenant or company scope;
//   settings:   the connection's version (updatedAt, which every write,
//               including a poll or a disable/re-enable, moves forward).
// Any change in any of these yields a different revision or null, so a
// pending review burns instead of dispatching. PAUSE/RESUME only.
// Flag N8N_RUN_AUTHORITY stays OFF until the activation review.
export interface ControlScope {
  tenantId: string;
  companyId: string;
  approvalId: string;
  runId: string;
  runStepId: string;
  connectionId: string;
  action: string;
  targetId: string;
}

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const version = "n8n-authority.v1";

export async function currentN8nAuthority(scope: ControlScope): Promise<{
  userId: string;
  revision: string;
} | null> {
  if (process.env.N8N_RUN_AUTHORITY !== "true") return null;
  const { tenantId, companyId, runId, runStepId, connectionId, action } = scope;
  if (![tenantId, companyId, runId, runStepId, connectionId].every(v => id.safeParse(v).success) ||
      !["PAUSE", "RESUME"].includes(action)) return null;
  try {
    return await tenantTx(async tx => {
      const run = await tx.run.findFirst({
        where: {
          id: runId, tenantId, trigger: "manual", status: { in: ["RUNNING", "WAITING_APPROVAL"] },
          pipeline: { companyId, company: { tenantId } },
        },
        select: { ownerUserId: true, mcpActor: { select: { userId: true, tenantId: true } } },
      });
      const userId = run?.mcpActor?.userId;
      if (!run || !userId || run.mcpActor?.tenantId !== tenantId || run.ownerUserId !== userId ||
          !id.safeParse(userId).success) return null;
      const step = await tx.runStep.findFirst({
        where: { id: runStepId, runId, agent: { companyId } },
        select: { agentId: true },
      });
      const user = await tx.user.findFirst({
        where: { id: userId, tenantId, role: { in: ["ADMIN", "OWNER"] } },
        select: { role: true, updatedAt: true },
      });
      const member = await tx.companyMember.findFirst({
        where: { tenantId, companyId, userId, company: { tenantId, status: "ACTIVE" } },
        select: { id: true, role: true, company: { select: { status: true, updatedAt: true } } },
      });
      const conn = await tx.externalConnection.findFirst({
        where: { id: connectionId, tenantId, platform: "N8N", enabled: true, OR: [{ companyId: null }, { companyId }] },
        select: {
          id: true, companyId: true, label: true, baseUrl: true, encryptedCredentials: true,
          pollIntervalSec: true, updatedAt: true,
        },
      });
      if (!step?.agentId || !user || !member || !conn) return null;
      const revision = createHash("sha256").update(JSON.stringify([
        version, tenantId, companyId, runId, runStepId, step.agentId, userId, user.role, user.updatedAt.toISOString(),
        member.id, member.role, member.company.status, member.company.updatedAt.toISOString(),
        conn.id, conn.companyId, conn.label, conn.baseUrl, conn.encryptedCredentials, conn.pollIntervalSec,
        conn.updatedAt.toISOString(),
      ])).digest("hex");
      return { userId, revision };
    }, { isolationLevel: "RepeatableRead" });
  } catch {
    return null;
  }
}
