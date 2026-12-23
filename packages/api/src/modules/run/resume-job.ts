/**
 * ENT-10: the job that continues a run after an approval, and the mark that keeps it from being lost.
 *
 * The mark is part of the decision's own activity row (`approval.approved`, `approval.rejected`):
 * details.resume is "open" from the commit of the decision until the job is known to be in the queue.
 * A process that dies in between, or a queue that does not answer, therefore leaves an open mark behind, and
 * approval-resume-sweeper.ts continues the run. The job id is fixed per approval, so an add that arrives late
 * and one from the sweeper are one job.
 */
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { enqueueRun } from "../pipeline/runner";

export const RESUME_OPEN = "open";
/** With Redis away BullMQ keeps an add in memory and never answers; nobody waits longer than this. */
export const QUEUE_ANSWER_MS = 10_000;

export class QueueTimeoutError extends Error {
  constructor() {
    super("The queue did not answer in time");
    this.name = "QueueTimeoutError";
  }
}

export async function withinQueueTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new QueueTimeoutError()), QUEUE_ANSWER_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** `outcome` replaces "open" and stays on the row for the audit trail. */
export async function closeResume(tx: Pick<Prisma.TransactionClient, "activityLog">, approvalId: string, tenantId: string, outcome: string) {
  const mark = await tx.activityLog.findFirst({
    where: { tenantId, resource: "approval", resourceId: approvalId, details: { path: ["resume"], equals: RESUME_OPEN } },
    select: { id: true, details: true },
  });
  if (!mark) return;
  await tx.activityLog.updateMany({ where: { id: mark.id, tenantId },
    data: { details: { ...(mark.details as Prisma.JsonObject), resume: outcome } } });
}

/** Queues the one job of this approval and closes its mark. Throws QueueTimeoutError when the queue is silent. */
export async function enqueueResume(runId: string, approvalId: string, tenantId: string): Promise<void> {
  await withinQueueTime(enqueueRun(runId, { jobId: `approval-${approvalId}` }));
  // The job is in the queue. A mark that stays open is closed by the sweeper, which finds the job first.
  await tenantTx((tx) => closeResume(tx, approvalId, tenantId, "queued")).catch((err) =>
    logger.warn({ runId, approvalId, err: (err as Error)?.name }, "Resume mark could not be closed"));
}
