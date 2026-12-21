import { createHash } from "node:crypto";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { currentPolicyRevision } from "../approval/scoped-policy";
import { retryStopEnabled } from "./adapters/types";

// The only issuer of n8n run authority. Preferences, request fields and model
// arguments never reach it. One RepeatableRead snapshot checks together:
//   user:       the trigger-recorded, immutable manual initiator of the run
//               (mcp_run_actors), still the run owner, still tenant ADMIN/OWNER
//               and still a member of the run's ACTIVE company;
//   run:        manual, live (RUNNING or WAITING_APPROVAL), in that company,
//               with the pinned step belonging to it and to an agent of it;
//   connection: the same enabled N8N row in tenant or company scope;
//   settings:   the connection's configuration version (config_version, drawn
//               from a sequence by a trigger on any change of id, tenant,
//               company, platform, label, base URL, credentials, poll interval
//               or enabled; so a disable/re-enable ABA burns, but a poll that
//               only writes last_polled_at, status, cursor or last_error does
//               not).
// These gates are re-checked at pin, decide and claim, so a role demote and
// restore between two checks cannot grant more than either check. The
// revision binds the scope, the membership row (a re-added membership burns)
// and the connection version. It does not bind user or company timestamps: an
// unauthenticated password-reset request must not be able to burn reviews.
// Activation needs MCP_RUN_AUTHORITY ON when the run starts: only then is the
// initiator recorded. PAUSE/RESUME, plus (OTO-03, EXTERNAL_RETRY_STOP ON) RETRY
// and STOP of one mirrored execution, each authorized on its own: the action is
// in every revision, so one decision never covers another action. Both flags
// stay OFF until the activation review.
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
const version = "n8n-authority.v2";
const executionVersion = "n8n-execution-control.v1";

export async function currentN8nAuthority(scope: ControlScope): Promise<{
  userId: string;
  revision: string;
} | null> {
  if (process.env.N8N_RUN_AUTHORITY !== "true") return null;
  const { tenantId, companyId, runId, runStepId, connectionId, action, targetId } = scope;
  const execution = action === "RETRY" || action === "STOP";
  if (![tenantId, companyId, runId, runStepId, connectionId].every(v => id.safeParse(v).success) ||
      !(["PAUSE", "RESUME"].includes(action) || (execution && retryStopEnabled() && id.safeParse(targetId).success))) {
    return null;
  }
  try {
    // Bind the tenant explicitly: the worker runs outside a request scope and
    // mcp_run_actors is tenant-RLS only.
    return await runWithTenant(tenantId, () => tenantTx(async tx => {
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
        select: { role: true },
      });
      const member = await tx.companyMember.findFirst({
        where: { tenantId, companyId, userId, company: { tenantId, status: "ACTIVE" } },
        select: { id: true },
      });
      const conn = await tx.externalConnection.findFirst({
        where: { id: connectionId, tenantId, platform: "N8N", enabled: true, OR: [{ companyId: null }, { companyId }] },
        select: {
          id: true, companyId: true, label: true, baseUrl: true, encryptedCredentials: true,
          pollIntervalSec: true, configVersion: true,
        },
      });
      if (!step?.agentId || !user || !member || !conn) return null;
      const bound: unknown[] = [
        version, tenantId, companyId, runId, runStepId, step.agentId, userId, user.role, member.id,
        conn.id, conn.companyId, conn.label, conn.baseUrl, conn.encryptedCredentials, conn.pollIntervalSec,
        conn.configVersion.toString(),
      ];
      if (execution) {
        // OTO-03: one execution of this connection, in the only state the
        // action can mean (RETRY a FAILED run, STOP a RUNNING one), under the
        // tenant's current policy epoch (ONY-06). Any change burns the review.
        const run = await tx.externalRun.findFirst({
          where: { connectionId: conn.id, externalId: targetId, connection: { tenantId } },
          select: { id: true, status: true },
        });
        if (!run || run.status !== (action === "RETRY" ? "FAILED" : "RUNNING")) return null;
        const epoch = await currentPolicyRevision(tx, tenantId);
        if (!epoch) return null;
        bound.push(executionVersion, action, targetId, run.id, run.status, epoch);
      }
      const revision = createHash("sha256").update(JSON.stringify(bound)).digest("hex");
      return { userId, revision };
    }, { isolationLevel: "RepeatableRead" }));
  } catch (err) {
    logger.warn({ runId, err: (err as Error)?.name }, "n8n run authority unavailable");
    return null;
  }
}
