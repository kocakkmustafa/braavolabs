import { tenantTx } from "../../lib/db";
import { transitionRun } from "../run/transition";

// SOH-05: a run is the lifetime of the budget, including resumes and retries.
// Identity comes from the persisted step, never from model-supplied arguments.
const MAX_QUESTIONS = 3;

export async function openBoundedQuestion(
  context: { runId?: string; runStepId?: string; tenantId: string; companyId: string; hierarchical?: "manager" | "worker" },
  toolName: string,
  question: string,
) {
  const { tenantId, companyId, runId, runStepId } = context;
  if (!tenantId || !companyId || !runId || !runStepId) return null;
  return tenantTx(async tx => {
    // Serialize quota reads with creation. All waiting-state changes and the
    // approval commit together, so a rollback leaves no orphaned question.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('agent-input'), hashtext(${runId}))`;
    const step = await tx.runStep.findFirst({
      where: {
        id: runStepId, runId, status: "RUNNING",
        run: { pipeline: { companyId, company: { tenantId } } },
        agent: { companyId },
      },
      select: { agentId: true },
    });
    if (!step?.agentId) return null;
    const count = await tx.approval.count({
      where: { tenantId, runId, type: "INPUT", metadata: { path: ["questionAgentId"], equals: step.agentId } },
    });
    if (count >= MAX_QUESTIONS) return "limit" as const;
    const parked = await transitionRun(tx, runId, "NEEDS_APPROVAL", {
      tenantId, legacyUnchecked: true, onlyIfStatus: ["RUNNING"],
    });
    if (!parked.ok) return null;
    const approval = await tx.approval.create({
      data: {
        tenantId, runId, type: "INPUT", status: "PENDING", description: question.slice(0, 2000),
        metadata: {
          toolName, question, questionAgentId: step.agentId,
          // Hierarchical answers travel via this step's durable checkpoint,
          // not the run-wide steering queue that the manager drains first.
          ...(context.hierarchical ? { runStepId } : {}),
        },
      },
      select: { id: true },
    });
    await tx.activityLog.create({
      data: {
        tenantId, actor: "system", action: "input.requested", resource: "run", resourceId: runId,
        details: { approvalId: approval.id, question: question.slice(0, 500) },
      },
    });
    return approval;
  });
}
