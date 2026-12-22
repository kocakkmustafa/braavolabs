import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { DEFAULT_GRANT_TTL_MS } from "../approval/exact-action";
import { isJobStateDualWriteEnabled, transitionRun } from "../run/transition";
import { consumeOrderedReview, deny, lockReviewScope, OrderedReviewUnavailable, planSteps, recordOrderedReview,
  requireIssuedInputs, reviewHash, sameStep,
  type ReviewScope } from "./ordered-review";
import type { StepGateInput, StepGateResult } from "./step-approval";

// EKP-08 c: the sequential run's side of an ordered review (docs/ordered-review.md).
// Reaching a step that names reviewers parks the run at that step and issues the
// review; the re-enqueued run spends the completed review and executes the step
// once. Every other outcome refuses the step.
type Tx = Prisma.TransactionClient;

/** Only the literal "true" opens the gate. Off: ordered steps are refused, as before. */
export function isOrderedReviewGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORDERED_REVIEW_GATE === "true";
}

/** The run's server-side review scope for one step, or a refusal. Nothing here comes from a client. */
export async function currentReviewScope(tx: Tx, tenantId: string, runId: string, stepIndex: number) {
  const run = await tx.run.findFirst({
    where: { id: runId, tenantId, pipeline: { company: { tenantId } } },
    select: { status: true, ownerUserId: true, planVersion: true, deadline: true, resumeCursor: true,
      pipeline: { select: { companyId: true, steps: true } } },
  });
  if (!run?.ownerUserId) deny();
  let actionHash: string;
  try { actionHash = reviewHash(run.pipeline.steps); } catch { return deny(); }
  const scope: ReviewScope = { runId, stepIndex, planVersion: run.planVersion, companyId: run.pipeline.companyId, actionHash };
  const row = await tx.orderedStepReview.findUnique({ where: { tenantId_runId_stepIndex: { tenantId, runId, stepIndex } } });
  return { run, owner: run.ownerUserId, scope, row };
}

export function notifyReviewer(userId: string, runId: string) {
  void notifyUser(userId, "approval", {
    title: "Approval needed",
    body: "A step is waiting for your signed decision",
    data: { kind: "run", id: runId },
  }).catch(() => undefined);
}

type Outcome = { kind: "consumed" } | { kind: "waiting"; notify?: string };

async function settle(tx: Tx, { tenantId, runId, stepIndex, stepName, agentRole, config }: StepGateInput): Promise<Outcome> {
  const { run, owner, scope, row } = await currentReviewScope(tx, tenantId, runId, stepIndex);
  if (row?.closed) {
    await consumeOrderedReview(tx, tenantId, scope, { name: stepName, agentRole, config });
    await releaseIssuedDeadline(tx, tenantId, runId, stepIndex, run.deadline);
    await setAsideQueuedSteering(tx, tenantId, runId, stepIndex);
    return { kind: "consumed" };
  }
  const parked = await transitionRun(tx, runId, "NEEDS_APPROVAL", {
    tenantId, onlyIfStatus: ["RUNNING"], extra: { resumeCursor: stepIndex },
  });
  if (!parked.ok) {
    // Paused, stopped or already parked by another delivery: leave the run as it is.
    const now = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { status: true } });
    if (!now || now.status === "RUNNING") deny();
    return { kind: "waiting" };
  }
  // An open review survives a pause or a plain resume; one that can no longer be signed is refused.
  if (row) {
    const { inputs, memberships } = await lockReviewScope(tx, tenantId, scope, "waiting");
    if (row.actionHash !== scope.actionHash || row.planVersion !== scope.planVersion ||
        memberships.join() !== row.memberships.join()) deny();
    await requireIssuedInputs(tx, tenantId, scope, inputs);
    return { kind: "waiting" };
  }
  const { orderedApprovers } = z.object({ orderedApprovers: z.array(z.string()).min(1) }).parse(config);
  // Reviews are signed against the run deadline. A run without one gets a day
  // for this review, given back when the review is spent.
  const issuedDeadline = run.deadline ? null : new Date(Date.now() + DEFAULT_GRANT_TTL_MS);
  if (issuedDeadline) {
    await tx.run.updateMany({ where: { id: runId, tenantId, deadline: null }, data: { deadline: issuedDeadline } });
  }
  await recordOrderedReview(tx, { tenantId, userId: owner }, { ...scope, kind: "select", reviewers: orderedApprovers },
    { issuedBy: "runner", issuedDeadline: issuedDeadline?.toISOString() ?? null });
  return { kind: "waiting", notify: orderedApprovers[0] };
}

/** Messages and answers queued before the step starts were never shown to the reviewers, so they must not reach the signed step. */
async function setAsideQueuedSteering(tx: Tx, tenantId: string, runId: string, stepIndex: number) {
  const { count } = await tx.steeringMessage.updateMany({
    where: { runId, run: { tenantId }, consumedAt: null }, data: { consumedAt: new Date() } });
  if (count > 0) await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
    action: "orderedReview.steeringSetAside", details: { stepIndex, count } } });
}

async function releaseIssuedDeadline(tx: Tx, tenantId: string, runId: string, stepIndex: number, deadline: Date | null) {
  if (!deadline) return;
  const issued = await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: runId, action: "orderedReview.selected" }, select: { details: true } });
  const ours = issued.some(({ details }) => {
    const d = details as { stepIndex?: unknown; issuedDeadline?: unknown } | null;
    return d?.stepIndex === stepIndex && d.issuedDeadline === deadline.toISOString();
  });
  if (ours) await tx.run.updateMany({ where: { id: runId, tenantId, deadline }, data: { deadline: null } });
}

/**
 * For a step that names no reviewers: once a run holds a review, its plan is
 * frozen. Otherwise removing the reviewers, or moving the step, would run it unsigned.
 */
export async function reviewedPlanUnchanged({ tenantId, runId, stepIndex, stepName, agentRole, config }: StepGateInput): Promise<boolean> {
  try {
    return await runWithTenant(tenantId, () => tenantTx(async tx => {
      const reviews = await tx.orderedStepReview.findMany({ where: { tenantId, runId }, select: { stepIndex: true, actionHash: true } });
      if (reviews.length === 0) return true;
      const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { pipeline: { select: { steps: true } } } });
      if (!run) return false;
      // The caller's copy counts too: the plan may have been edited, loaded and restored.
      const stored = planSteps(run.pipeline.steps)[stepIndex];
      const actionHash = reviewHash(run.pipeline.steps);
      return !!stored && sameStep({ name: stepName, agentRole, config }, stored) &&
        reviews.every(r => r.stepIndex !== stepIndex && r.actionHash === actionHash);
    }));
  } catch (err) {
    if (err instanceof z.ZodError) return false;
    throw err;
  }
}

/** Called by the step gate before a step with named reviewers runs. */
export async function passOrderedReview(input: StepGateInput): Promise<StepGateResult> {
  const refuse = { proceed: false, reason: "gate_unavailable", message: "Ordered review unavailable" } as const;
  // The review is bound to the lifecycle state, which only dual write maintains.
  if (!isJobStateDualWriteEnabled()) return refuse;
  let outcome: Outcome;
  try {
    // The worker is system-scoped; bind the run's tenant for the whole unit.
    outcome = await runWithTenant(input.tenantId, () => tenantTx(tx => settle(tx, input)));
  } catch (err) {
    if (!(err instanceof OrderedReviewUnavailable) && !(err instanceof z.ZodError)) throw err;
    logger.warn({ runId: input.runId, stepIndex: input.stepIndex }, "Ordered review refused the step");
    return refuse;
  }
  if (outcome.kind === "consumed") return { proceed: true, gated: true };
  if (outcome.notify) notifyReviewer(outcome.notify, input.runId);
  return { proceed: false, reason: "awaiting_approval", approvalId: `ordered-review:${input.stepIndex}` };
}
