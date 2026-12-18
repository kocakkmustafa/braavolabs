import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { readWorkSession } from "../../lib/work-session";
import { projectWorkSession } from "../spend-cap/work-session";

// Every refresh, including Redis callbacks, resolves the authenticated
// actor again. Never trust a session id or membership list from the client.
export async function readWorkSessionUsage(actor: { tenantId: string; userId: string }, runId: string) {
  const { tenantId, userId } = actor;
  if (!tenantId || !userId || !runId) return null;
  try {
    return await runWithTenant(tenantId, () => tenantTx(async tx => {
      const membership = await readWorkSession(tx, { tenantId, userId }, runId);
      if (!membership) return null;
      const { companyId, runIds } = membership;
      const runs = await tx.run.findMany({
        where: { id: { in: runIds }, tenantId, workspaceId: companyId, ownerUserId: userId,
          pipeline: { companyId, company: { tenantId } } },
        select: { id: true, pipelineId: true }, orderBy: { id: "asc" },
      });
      const rows = await tx.spendHold.findMany({
        where: { tenantId, runId: { in: runIds } },
        select: { runId: true, tenantId: true, companyId: true, projectId: true, callId: true,
          agentId: true, model: true, state: true, actual: true },
        orderBy: { callId: "asc" },
      });
      return projectWorkSession(tenantId, runId, membership, runs, rows);
    }, { isolationLevel: "RepeatableRead" }));
  } catch {
    return null;
  }
}
