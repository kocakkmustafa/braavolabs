import type { Prisma, RunStatus } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { isOrderedReviewGateEnabled, signedStepOpen } from "../pipeline/ordered-review";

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
