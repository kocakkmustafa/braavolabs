import { Router } from "express";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { requirePermission } from "../../middleware/require-permission";
import { hasOpenApproval } from "../approval/exact-action";
import type { JobState } from "../run/job-state";
import { assertTransitioned, resumeToRunning, revertRunAfterEnqueueFailure } from "../run/resume";
import { closeRunResumes, holdRunResumes } from "../run/resume-job";
import { transitionRun } from "../run/transition";
import { deny, lockReviewScope, OrderedReviewUnavailable, recordOrderedReview, requireIssuedInputs, reviewedAgent } from "./ordered-review";
import { currentReviewScope, isOrderedReviewGateEnabled, notifyReviewer } from "./ordered-review-gate";
import { lockSignerKey, orderedSigningFields } from "./ordered-review-signer";
import { enqueueRun } from "./runner";

// EKP-08 c: the named reviewer's side of an ordered review (docs/ordered-review.md).
// The session only identifies the reviewer; the decision counts through the
// signature of that reviewer's own enrolled phone key.
type Actor = { tenantId: string; userId: string };

const keyQuery = z.object({ deviceId: z.string().min(1).max(200), keyId: z.string().min(1).max(200) });
const decision = z.strictObject({
  stepIndex: z.number().int().nonnegative(), position: z.number().int().nonnegative(), challenge: z.string().uuid(),
  decision: z.enum(["APPROVED", "REJECTED"]), envelope: z.record(z.string(), z.unknown()),
});

/** What the reviewer whose turn it is must see and sign. Anyone else gets a refusal. */
export async function readOrderedReview({ tenantId, userId }: Actor, runId: string, key: z.infer<typeof keyQuery>) {
  return tenantTx(async tx => {
    const cursor = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { resumeCursor: true } });
    if (cursor?.resumeCursor == null) deny();
    const { scope, row } = await currentReviewScope(tx, tenantId, runId, cursor.resumeCursor);
    if (!row || row.closed) deny();
    const s = await lockReviewScope(tx, tenantId, scope, "waiting");
    if (s.orderedApprovers[row.position] !== userId || row.actionHash !== scope.actionHash) deny();
    await requireIssuedInputs(tx, tenantId, scope, s.inputs);
    const signer = await lockSignerKey(tx, { tenantId, userId }, key.deviceId, key.keyId);
    if (!signer) throw new AppError(409, "An enrolled phone key is required to sign this review");
    const fields = (d: "APPROVED" | "REJECTED") => orderedSigningFields({ tenantId, userId, runId, stepIndex: scope.stepIndex,
      position: row.position, challenge: row.challenge, actionHash: scope.actionHash, expiresAt: s.deadline, decision: d }, signer);
    return {
      runId, stepIndex: scope.stepIndex, position: row.position, reviewerCount: s.orderedApprovers.length,
      challenge: row.challenge, expiresAt: s.deadline.toISOString(),
      step: { name: s.step.name, agentRole: s.step.agentRole, config: s.step.config },
      // Signed together with the plan: the definition the step will run with.
      agent: reviewedAgent(s.agent),
      sign: { APPROVED: fields("APPROVED"), REJECTED: fields("REJECTED") },
    };
  });
}

/** Records one signed decision and, in the same transaction, moves the run when the review closes. */
export async function decideOrderedReview(actor: Actor, runId: string, raw: unknown) {
  const body = decision.parse(raw);
  const { tenantId } = actor;
  const result = await tenantTx(async tx => {
    const { scope } = await currentReviewScope(tx, tenantId, runId, body.stepIndex);
    const { position, challenge, envelope } = body;
    const recorded = await recordOrderedReview(tx, actor,
      { ...scope, kind: "decide", position, challenge, envelope, decision: body.decision });
    if (!recorded.closed) {
      return { closed: false, start: false, from: "NEEDS_APPROVAL" as JobState, next: recorded.reviewer };
    }
    if (body.decision === "REJECTED") {
      assertTransitioned(await transitionRun(tx, runId, "CANCELLED", {
        tenantId, onlyIfStatus: ["WAITING_APPROVAL"], extra: { completedAt: new Date() },
      }), { status: 409, message: "Run cannot be cancelled from its current state" });
      return { closed: true, start: false, from: "NEEDS_APPROVAL" as JobState };
    }
    // Another undecided approval still holds the run; its decision starts it.
    if (await hasOpenApproval(tx, runId)) return { closed: true, start: false, from: "NEEDS_APPROVAL" as JobState };
    const { from } = await resumeToRunning(tx, runId, tenantId, { rejectIfAlreadyRunning: true });
    await holdRunResumes(tx, runId, tenantId);
    return { closed: true, start: true, from };
  });
  if (result.next) notifyReviewer(result.next, runId);
  let resumed = false;
  if (result.start) {
    try {
      await enqueueRun(runId);
      await closeRunResumes(runId, tenantId);
      resumed = true;
    } catch (err) {
      // The signed decision stands; the run goes back to waiting and /runs/:id/resume starts it.
      logger.error({ runId, err }, "Ordered review closed but the run could not be enqueued");
      await tenantTx(tx => revertRunAfterEnqueueFailure(tx, runId, tenantId, result.from)).catch(() => undefined);
    }
  }
  // resumeNeeded: approved, but the run could not be queued; /runs/:id/resume starts it.
  return { decision: body.decision, closed: result.closed, resumed, resumeNeeded: result.start && !resumed };
}

export const orderedReviewRouter = Router();
const limiter = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:ordered-review" });

orderedReviewRouter.use(authMiddleware);
orderedReviewRouter.use((_req, _res, next) => next(isOrderedReviewGateEnabled() ? undefined : new AppError(404, "Not found")));

function refusal(err: unknown, status: number) {
  return err instanceof OrderedReviewUnavailable ? new AppError(status, "Ordered review unavailable") : err;
}

// GET /api/v1/pipelines/ordered-reviews/:runId?deviceId=&keyId=
orderedReviewRouter.get("/:runId", limiter, requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    res.json(await readOrderedReview({ tenantId, userId }, req.params.runId as string, keyQuery.parse(req.query)));
  } catch (err) { next(refusal(err, 404)); }
});

// POST /api/v1/pipelines/ordered-reviews/:runId/decide
orderedReviewRouter.post("/:runId/decide", limiter, requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    res.json({ success: true, ...await decideOrderedReview({ tenantId, userId }, req.params.runId as string, req.body) });
  } catch (err) { next(refusal(err, 409)); }
});
