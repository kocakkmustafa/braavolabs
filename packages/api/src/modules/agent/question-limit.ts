import { tenantTx } from "../../lib/db";
import { waitingColumns } from "../approval/wait-switch";
import { transitionRun } from "../run/transition";

// SOH-05: a run is the lifetime of the budget, including resumes and retries.
// Identity comes from the persisted step, never from model-supplied arguments.
const MAX_QUESTIONS = 3;
class QuestionLimitReached extends Error {}

export async function openBoundedQuestion(
  context: { runId?: string; runStepId?: string; tenantId: string; companyId: string; hierarchical?: "manager" | "worker" },
  toolName: string,
  question: string,
) {
  const { tenantId, companyId, runId, runStepId } = context;
  if (!tenantId || !companyId || !runId || !runStepId) return null;
  return tenantTx(async tx => {
    const step = await tx.runStep.findFirst({
      where: {
        id: runStepId, runId, status: "RUNNING",
        run: { pipeline: { companyId, company: { tenantId } } },
        agent: { companyId },
      },
      select: { agentId: true },
    });
    if (!step?.agentId) return null;
    // Winning the RUNNING -> WAITING_APPROVAL update locks this run until
    // commit. Count only after that lock, including earlier answered questions.
    // Throw on exhaustion to roll back the wait transition as well.
    const parked = await transitionRun(tx, runId, "NEEDS_APPROVAL", {
      tenantId, legacyUnchecked: true, onlyIfStatus: ["RUNNING"],
    });
    if (!parked.ok || parked.noop) return null;
    const count = await tx.approval.count({
      where: { tenantId, runId, type: "INPUT", metadata: { path: ["questionAgentId"], equals: step.agentId } },
    });
    if (count >= MAX_QUESTIONS) throw new QuestionLimitReached();
    const approval = await tx.approval.create({
      data: {
        ...waitingColumns(),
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
  }).catch((error: unknown) => {
    if (error instanceof QuestionLimitReached) return "limit" as const;
    throw error;
  });
}
