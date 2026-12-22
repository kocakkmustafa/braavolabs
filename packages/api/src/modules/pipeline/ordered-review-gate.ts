import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { DEFAULT_GRANT_TTL_MS, hasOpenApproval } from "../approval/exact-action";
import { isJobStateDualWriteEnabled, transitionRun } from "../run/transition";
import { consumeOrderedReview, deny, isOrderedReviewGateEnabled, isSpent, issuedReviews, loadReviewedAgent, lockReviewScope,
  OrderedReviewUnavailable, planHash, planSteps, recordOrderedReview, requireIssuedInputs, reviewHash, sameStep,
  type ReviewScope } from "./ordered-review";
import { hasOrderedReview } from "./ordered-review-signer";
import type { StepGateInput, StepGateResult } from "./step-approval";

// EKP-08 c: the sequential run's side of an ordered review (docs/ordered-review.md).
// Reaching a step that names reviewers parks the run at that step and issues the
// review; the re-enqueued run spends the completed review and executes the step
// once. Every other outcome refuses the step.
type Tx = Prisma.TransactionClient;

export { isOrderedReviewGateEnabled };

/**
 * The run's server-side review scope for one step, or a refusal. Nothing here comes from a client.
 * The runner passes the agent it will execute; a reviewer's request takes the agent the review was issued for.
 */
export async function currentReviewScope(tx: Tx, tenantId: string, runId: string, stepIndex: number, executingAgentId?: string) {
  const run = await tx.run.findFirst({
    where: { id: runId, tenantId, pipeline: { company: { tenantId } } },
    select: { status: true, ownerUserId: true, planVersion: true, deadline: true, resumeCursor: true,
      pipeline: { select: { companyId: true, steps: true } } },
  });
  if (!run?.ownerUserId) deny();
  const companyId = run.pipeline.companyId;
  const agentId = executingAgentId ?? (await issuedReviews(tx, tenantId, runId)).find(d => d.stepIndex === stepIndex)?.agentId;
  if (typeof agentId !== "string") deny();
  const agent = await loadReviewedAgent(tx, tenantId, companyId, agentId);
  let actionHash: string;
  try { actionHash = reviewHash(run.pipeline.steps, agent); } catch { return deny(); }
  const scope: ReviewScope = { runId, stepIndex, planVersion: run.planVersion, companyId, agentId, actionHash };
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

type Outcome = { kind: "consumed" } | { kind: "waiting"; notify?: string } | { kind: "stopped"; status: string };

async function settle(tx: Tx, { tenantId, runId, stepIndex, stepName, agentRole, config, agent }: StepGateInput): Promise<Outcome> {
  if (!agent || typeof agent.id !== "string") deny();
  const { run, owner, scope, row } = await currentReviewScope(tx, tenantId, runId, stepIndex, agent.id);
  if (row?.closed) {
    // Spent, rejected or lapsed, or signed while another approval holds the run: only a running run can spend it.
    if (run.status !== "RUNNING") return { kind: "stopped", status: run.status };
    await consumeOrderedReview(tx, tenantId, scope, { name: stepName, agentRole, config, agent });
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
    // Only an open review of this very step is something to wait for (a rerun can reach a finished or paused run).
    const open = now.status === "WAITING_APPROVAL" &&
      await tx.orderedStepReview.count({ where: { tenantId, runId, stepIndex, closed: false } }) > 0;
    return open ? { kind: "waiting" } : { kind: "stopped", status: now.status };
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
      const reviews = await tx.orderedStepReview.findMany({ where: { tenantId, runId }, select: { stepIndex: true } });
      if (reviews.length === 0) return true;
      const issued = await issuedReviews(tx, tenantId, runId);
      const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { pipeline: { select: { steps: true } } } });
      if (!run) return false;
      // The caller's copy counts too: the plan may have been edited, loaded and restored.
      const stored = planSteps(run.pipeline.steps)[stepIndex];
      const plan = planHash(run.pipeline.steps);
      return !!stored && sameStep({ name: stepName, agentRole, config }, stored) && reviews.every(r => {
        const records = issued.filter(d => d.stepIndex === r.stepIndex);
        return r.stepIndex !== stepIndex && records.length === 1 && records[0].planHash === plan;
      });
    }));
  } catch (err) {
    if (err instanceof z.ZodError) return false;
    throw err;
  }
}

/**
 * A manager delegates freely and cannot stop at a named step, so a plan that asks for ordered
 * signatures never runs under one, with the flag ON or OFF. With the flag ON neither does a run
 * that already holds a review (its pipeline was switched to a manager afterwards).
 */
export async function hierarchicalReviewRefusal(tenantId: string, runId: string, steps: unknown): Promise<string | null> {
  if (Array.isArray(steps) && steps.some(hasOrderedReview)) {
    return "Ordered signatures cannot be enforced in hierarchical pipelines; run refused.";
  }
  if (!isOrderedReviewGateEnabled()) return null;
  const held = await runWithTenant(tenantId, () => tenantTx(tx => tx.orderedStepReview.count({ where: { tenantId, runId } })));
  return held > 0 ? "The plan changed after an ordered review was issued; start a new run" : null;
}

const LAPSED_PAGE = 200;

/**
 * Hourly, from the approval expiry cron: a run that still waits at a review after its deadline is cancelled
 * and the review closed, like an expired approval. That includes a fully signed review whose run was never
 * started; one held by another approval is left to that approval. The step never starts. Returns how many.
 */
export async function closeLapsedReviews(now: Date): Promise<number> {
  if (!isOrderedReviewGateEnabled() || !isJobStateDualWriteEnabled()) return 0;
  let closed = 0;
  let after = "";
  for (;;) {
    // System scope. The reviews themselves are readable only inside their tenant, so they are checked per run below.
    const runs = await prisma.run.findMany({
      where: { id: { gt: after }, status: "WAITING_APPROVAL", deadline: { lte: now }, resumeCursor: { not: null } },
      select: { id: true, resumeCursor: true, pipeline: { select: { company: { select: { tenantId: true } } } } },
      orderBy: { id: "asc" }, take: LAPSED_PAGE,
    });
    for (const run of runs) {
      try {
        const { tenantId } = run.pipeline.company;
        if (await runWithTenant(tenantId, () => tenantTx(tx => closeLapsed(tx, tenantId, run.id, run.resumeCursor!, now)))) closed += 1;
      } catch (err) {
        logger.error({ runId: run.id, err }, "Closing a lapsed ordered review failed");
      }
    }
    if (runs.length < LAPSED_PAGE) return closed;
    after = runs[runs.length - 1].id;
  }
}

async function closeLapsed(tx: Tx, tenantId: string, runId: string, stepIndex: number, now: Date): Promise<boolean> {
  const key = { tenantId, runId, stepIndex };
  const row = await tx.orderedStepReview.findFirst({ where: key, select: { closed: true, challenge: true, decisions: true } });
  if (!row || isSpent(row.decisions) || (row.closed && await hasOpenApproval(tx, runId))) return false;
  // The run row first, as in a decision. A signature can no longer land: it needs a live deadline.
  const cancelled = await transitionRun(tx, runId, "CANCELLED", { tenantId, onlyIfStatus: ["WAITING_APPROVAL"], extra: { completedAt: new Date() } });
  if (!cancelled.ok) return false;
  const still = await tx.run.count({ where: { id: runId, tenantId, resumeCursor: stepIndex, deadline: { lte: now } } });
  const ended = await tx.orderedStepReview.updateMany({ where: { ...key, challenge: row.challenge }, data: { closed: true } });
  if (still !== 1 || ended.count !== 1) deny(); // decided or moved meanwhile: roll the cancel back
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
    action: "orderedReview.expired", details: { stepIndex } } });
  return true;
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
  if (outcome.kind === "stopped") {
    return { proceed: false, reason: "run_not_running",
      message: `The step was not run: its run is ${outcome.status} and no signature is being waited for` };
  }
  if (outcome.notify) notifyReviewer(outcome.notify, input.runId);
  return { proceed: false, reason: "awaiting_approval", approvalId: `ordered-review:${input.stepIndex}` };
}
