import { createHash } from "node:crypto";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { currentPolicyRevision } from "../approval/scoped-policy";
import { needsPinnedApproval, retryStopEnabled, runAuthorityEnabled } from "./adapters/types";
import { allowedTarget, makeScenario } from "./webhook";
import type { Prisma } from "@prisma/client";

// The only issuer of run authority for an external control: every n8n control and
// (ENT-10, MAKE_RUN_AUTHORITY) PAUSE/RESUME of a Make scenario and (OTO-03) RETRY/STOP of its executions; one mechanism. Preferences, request fields and model
// arguments never reach it. One RepeatableRead snapshot checks together:
//   user:       the trigger-recorded, immutable manual initiator of the run
//               (mcp_run_actors), still the run owner, still tenant ADMIN/OWNER
//               and still a member of the run's ACTIVE company;
//   run:        manual, live (RUNNING or WAITING_APPROVAL), in that company,
//               with the pinned step belonging to it and to an agent of it;
//   connection: the same enabled N8N or MAKE row in tenant or company scope; for
//               MAKE the target is the one scenario its base URL names;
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
// in every revision, so one decision never covers another action. Each platform
// has its own switch (N8N_RUN_AUTHORITY, MAKE_RUN_AUTHORITY); all flags stay OFF
// until the activation review.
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
const versions = { N8N: "n8n-authority.v2", MAKE: "make-authority.v1" };
const executionVersion = "execution-control.v2";

export async function currentN8nAuthority(scope: ControlScope): Promise<{
  userId: string;
  revision: string;
} | null> {
  if (!grantable(scope).length) return null;
  try {
    // Bind the tenant explicitly: the worker runs outside a request scope and
    // mcp_run_actors is tenant-RLS only.
    return await runWithTenant(scope.tenantId, () => tenantTx(tx => authorityIn(tx, scope), { isolationLevel: "RepeatableRead" }));
  } catch (err) {
    logger.warn({ runId: scope.runId, err: (err as Error)?.name }, "external run authority unavailable");
    return null;
  }
}

/** The platforms this action could be granted on now; empty means refused before anything is read. */
function grantable(scope: ControlScope) {
  const { tenantId, companyId, runId, runStepId, connectionId, action, targetId } = scope;
  const execution = action === "RETRY" || action === "STOP";
  if (![tenantId, companyId, runId, runStepId, connectionId].every(v => id.safeParse(v).success) ||
      !(["PAUSE", "RESUME"].includes(action) || (execution && retryStopEnabled() && id.safeParse(targetId).success))) {
    return [];
  }
  return (["N8N", "MAKE"] as const).filter(p => runAuthorityEnabled(p) && needsPinnedApproval(p, action));
}

/** The same check inside the caller's transaction (the control spend); its errors end that transaction. */
export async function authorityIn(tx: Prisma.TransactionClient, scope: ControlScope): Promise<{
  userId: string;
  revision: string;
} | null> {
  const platforms = grantable(scope);
  if (!platforms.length) return null;
  const { tenantId, companyId, runId, runStepId, connectionId, action, targetId } = scope;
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
    where: { id: connectionId, tenantId, platform: { in: platforms }, enabled: true, OR: [{ companyId: null }, { companyId }] },
    select: {
      id: true, tenantId: true, platform: true, enabled: true, companyId: true, label: true, baseUrl: true, encryptedCredentials: true,
      pollIntervalSec: true, configVersion: true,
    },
  });
  if (!step?.agentId || !user || !member || !conn) return null;
  if (conn.platform === "MAKE" && !allowedTarget(conn, action, targetId)) return null;
  const bound: unknown[] = [
    versions[conn.platform as "N8N" | "MAKE"], tenantId, companyId, runId, runStepId, step.agentId, userId, user.role, member.id,
    conn.id, conn.companyId, conn.label, conn.baseUrl, conn.encryptedCredentials, conn.pollIntervalSec,
    conn.configVersion.toString(),
  ];
  if (action === "RETRY" || action === "STOP") {
    // OTO-03: one execution of this connection, in the only state the
    // action can mean (RETRY a FAILED run, STOP a RUNNING one), under the
    // tenant's current policy epoch (ONY-06). Any change burns the review.
    const run = await tx.externalRun.findFirst({
      where: { connectionId: conn.id, externalId: targetId, connection: { tenantId } },
      select: { id: true, status: true, workflowId: true },
    });
    if (!run || run.status !== (action === "RETRY" ? "FAILED" : "RUNNING")) return null;
    // A retry starts work again, so the workflow it belongs to must be known. Every Make call names the scenario in
    // its path: the row must be of the one the connection stands for now. An n8n STOP only ends the execution it names.
    if (action === "RETRY" || conn.platform === "MAKE") {
      if (!run.workflowId || (conn.platform === "MAKE" && run.workflowId !== makeScenario(conn.baseUrl))) return null;
      bound.push(run.workflowId);
    }
    const epoch = await currentPolicyRevision(tx, tenantId);
    if (!epoch) return null;
    bound.push(executionVersion, action, targetId, run.id, run.status, epoch);
  }
  const revision = createHash("sha256").update(JSON.stringify(bound)).digest("hex");
  return { userId, revision };
}
