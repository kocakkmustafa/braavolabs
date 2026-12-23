import type { Prisma, RunStatus } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { isOrderedReviewGateEnabled, openSignedSteps, signedStepOpen } from "../pipeline/ordered-review";

export const STEERABLE_STATUSES = ["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL"] as const;

/**
 * Read the latest committed status after waiting for any transition in progress.
 * Both operator paths hold only the run row through their short tenant transaction.
 * NO KEY UPDATE also serializes concurrent chat backlog checks without blocking FK reads.
 */
export async function lockRunForSteering(tx: Prisma.TransactionClient, tenantId: string, runId: string) {
  const [run] = await tx.$queryRaw<Array<{ id: string; status: RunStatus }>>`
    SELECT r.id, r.status::text AS status FROM runs r
    JOIN pipelines p ON p.id = r.pipeline_id
    JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND c.tenant_id = ${tenantId}
    FOR NO KEY UPDATE OF r
  `;
  if (!run) throw new AppError(404, "Run not found");
  return { id: run.id, steerable: (STEERABLE_STATUSES as readonly RunStatus[]).includes(run.status) };
}

/**
 * EKP-08 d (ORDERED_REVIEW_GATE, default OFF): while a signed step runs, its agent takes no text the reviewers did not
 * see. Refused rather than held: the sender learns at once that nobody will read it, and no message waits for a step that
 * may never come. Call it after the run row is locked: spending a review takes the same lock, so there is no gap.
 */
export async function refuseDuringSignedStep(tx: Prisma.TransactionClient, tenantId: string, runId: string, answer = false) {
  if (!isOrderedReviewGateEnabled() || !(await signedStepOpen(tx, tenantId, runId))) return;
  throw new AppError(409, answer
    ? "This question comes from a step that was signed by its reviewers, so it cannot take an answer while that step is open. Try again if the step completes; otherwise stop this run and start a new one."
    : "This run is on a step that was signed by its reviewers and takes no new instructions. Send it again when the step has ended, or stop the run.",
    undefined, "signed_step_running");
}

/**
 * EKP-08 w (ORDERED_REVIEW_GATE, default OFF): the result of a decided approval is written for the agent by the server.
 * A signed step only gets the results of what it asked for itself; one that belongs to something older was not in front of
 * its reviewers. It is stored as read, so it stays in the run's record and never reaches the agent. Locks the run row.
 */
export async function resultForAgent(tx: Prisma.TransactionClient, tenantId: string, runId: string, approvalId: string): Promise<{ consumedAt?: Date }> {
  if (!isOrderedReviewGateEnabled()) return {};
  await lockRunForSteering(tx, tenantId, runId);
  const open = await openSignedSteps(tx, tenantId, runId);
  if (open.length === 0) return {};
  const [approval, attempt] = await Promise.all([
    tx.approval.findFirst({ where: { id: approvalId, tenantId, runId }, select: { createdAt: true, type: true, metadata: true } }),
    tx.runStep.findFirst({ where: { runId, run: { tenantId }, stepIndex: { in: open } }, orderBy: { createdAt: "desc" }, select: { id: true, createdAt: true } }),
  ]);
  // An external control names the step that asked: a rerun of an older step can ask while the signed one works. A denied
  // sandbox escape is a fixed text of the server, so its time is enough.
  const asked = (approval?.metadata as { runStepId?: unknown } | null | undefined)?.runStepId;
  if (approval && attempt && (approval.type === "EXTERNAL_CONTROL" ? asked === attempt.id : approval.createdAt >= attempt.createdAt)) return {};
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
    action: "orderedReview.resultSetAside", details: { approvalId, stepIndex: open[0] } } });
  return { consumedAt: new Date() };
}

/**
 * EKP-08 w: a handoff moves a step to another provider and model than its reviewers signed, and stops it at once. Refused
 * while a step with named reviewers waits for signatures or was signed and has not completed.
 */
export async function refuseHandoffOfReviewedStep(tx: Prisma.TransactionClient, tenantId: string, runId: string) {
  if (!isOrderedReviewGateEnabled()) return;
  await lockRunForSteering(tx, tenantId, runId);
  const waiting = await tx.orderedStepReview.findMany({ where: { tenantId, runId }, select: { stepIndex: true } });
  if (waiting.length === 0) return;
  const done = await tx.runStep.findMany({ where: { runId, run: { tenantId }, status: "COMPLETED", stepIndex: { in: waiting.map(r => r.stepIndex) } },
    select: { stepIndex: true } });
  if (waiting.every(r => done.some(d => d.stepIndex === r.stepIndex))) return;
  throw new AppError(409, "This run is on a step that named reviewers sign, so it cannot move to another provider. Wait until the step has ended, or stop the run.",
    undefined, "signed_step_running");
}
