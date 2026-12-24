/**
 * OTO-03 with ENT-10: the ids an agent needs for `external_control`: the n8n and Make connections, the flows and the
 * executions its own run may act on now. Only connections of the acting company or tenant-wide ones, and only actions
 * that could be granted: a pinned action is named only when the person the run acts for may still control automations.
 * The answer carries no address and no credential; names come from outside, so they are cut and addresses in them are
 * removed. It is no permission: `external_control` checks everything again and a person approves.
 * Switch EXTERNAL_TARGET_LIST, OFF: the tool does not exist.
 */
import { prisma, tenantTx } from "../../lib/db";
import { getToolCallContext } from "../../lib/tool-call-context";
import { executionControlEnabled, needsPinnedApproval, runAuthorityEnabled, type ExternalActionType } from "./adapters/types";
import { capabilitiesFor, listExternalWorkflows } from "./control";
import { runActorIn } from "./n8n-authority";
import { allowedTarget, companyScope, makeScenario } from "./webhook";

export const TARGET_LIST_TOOL = "list_external_automations";
/** Rollout switch: the literal "true" only, read at call time. */
export const targetListEnabled = () => process.env.EXTERNAL_TARGET_LIST === "true";

const MAX_CONNECTIONS = 50;
const MAX_FLOWS = 200;
const MAX_EXECUTIONS = 25;

/** A name from outside as one short line without addresses. */
export function plainName(value: unknown): string {
  return String(value ?? "")
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]")
    .replace(/\S+@\S+/g, "[address]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\S*/g, "[address]")
    .replace(/(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?::\d+)?(?:\/\S*)?/gu, "[address]")
    .trim().slice(0, 120);
}

/** The actions a run could request on this platform; `mayPin`: its person may control automations. */
function actionsOn(platform: string, mayPin: boolean): ExternalActionType[] {
  const can = capabilitiesFor(platform);
  const pinnable = mayPin && runAuthorityEnabled(platform);
  const ready = (type: ExternalActionType) => !needsPinnedApproval(platform, type) || pinnable;
  return [
    ...(can.trigger && ready("TRIGGER") ? ["TRIGGER" as const] : []),
    ...(can.pauseResume && ready("PAUSE") ? ["PAUSE" as const, "RESUME" as const] : []),
    ...(executionControlEnabled(platform) && pinnable ? ["RETRY" as const, "STOP" as const] : []),
  ];
}

export async function listAgentTargets(input: unknown) {
  if (!targetListEnabled()) throw new Error("Not available");
  // The acting tenant, company and run come from the executor, never from the model.
  const { tenantId, companyId, runId, runStepId } = getToolCallContext() ?? {};
  if (!tenantId || !runId || !runStepId) throw new Error("This needs a pipeline run");
  const { connectionId } = (input ?? {}) as { connectionId?: unknown };
  const mayPin = !!companyId && !!await tenantTx(tx => runActorIn(tx, { tenantId, companyId, runId, runStepId }), { isolationLevel: "RepeatableRead" });
  const where = { tenantId, enabled: true, OR: companyScope(companyId || null) };

  if (typeof connectionId !== "string" || !connectionId) {
    const rows = await prisma.externalConnection.findMany({
      where: { ...where, platform: { in: ["N8N", "MAKE"] } },
      select: { id: true, platform: true, label: true },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: MAX_CONNECTIONS + 1,
    });
    return {
      connections: rows.slice(0, MAX_CONNECTIONS).flatMap(row => {
        const actions = actionsOn(row.platform, mayPin);
        return actions.length ? [{ connectionId: row.id, platform: row.platform, name: plainName(row.label), actions }] : [];
      }),
      truncated: rows.length > MAX_CONNECTIONS,
      next: "Call again with one connectionId for its flows and executions.",
    };
  }

  const conn = await prisma.externalConnection.findFirst({ where: { ...where, id: connectionId, platform: { in: ["N8N", "MAKE"] } } });
  const actions = conn ? actionsOn(conn.platform, mayPin) : [];
  if (!conn || !actions.length) throw new Error("No connection this run may act on");

  // The reason of a failure can name the address, so only the fact is told.
  const flows = await listExternalWorkflows(conn).then(
    list => list.filter(flow => allowedTarget(conn, "PAUSE", flow.id)), () => null);
  const executions = async (action: "RETRY" | "STOP") => {
    if (!actions.includes(action)) return [];
    const scenario = conn.platform === "MAKE" ? makeScenario(conn.baseUrl) : undefined;
    if (scenario === null) return [];
    const rows = await prisma.externalRun.findMany({
      where: {
        connectionId: conn.id, connection: { tenantId }, status: action === "RETRY" ? "FAILED" : "RUNNING",
        ...(scenario ? { workflowId: scenario } : action === "RETRY" ? { workflowId: { not: null } } : {}),
      },
      select: { externalId: true, workflowId: true, workflowName: true, startedAt: true },
      orderBy: [{ startedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
      take: MAX_EXECUTIONS,
    });
    return rows.filter(row => allowedTarget(conn, action, row.externalId)).map(row => ({
      targetId: row.externalId, flowId: row.workflowId, flow: plainName(row.workflowName), startedAt: row.startedAt?.toISOString() ?? null,
    }));
  };
  return {
    connectionId: conn.id, platform: conn.platform, name: plainName(conn.label), actions,
    flows: (flows ?? []).slice(0, MAX_FLOWS).map(flow => ({ targetId: flow.id, name: plainName(flow.name), active: flow.active ?? null })),
    ...(flows ? { truncated: flows.length > MAX_FLOWS } : { flowsUnavailable: "The platform did not answer. Nothing is known about its flows now." }),
    // Newest first, as of the last check of the platform.
    failedExecutions: await executions("RETRY"),
    runningExecutions: await executions("STOP"),
  };
}
