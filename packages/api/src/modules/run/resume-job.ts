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
/**
 * With Redis away BullMQ keeps an add in memory and never answers; nobody waits longer than this. Short, because
 * a decision may already have waited 12 seconds for the platform and the desktop gives up after 15.
 */
export const QUEUE_ANSWER_MS = 2_500;

export const resumeJobId = (approvalId: string) => `approval-${approvalId}`;

export class QueueTimeoutError extends Error {
  constructor() {
    super("The queue did not answer in time");
    this.name = "QueueTimeoutError";
  }
}

export async function withinQueueTime<T>(work: Promise<T>, ms = QUEUE_ANSWER_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new QueueTimeoutError()), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `outcome` replaces "open" and stays on the row for the audit trail. `cancel` (OTO-02): the same mark for a rejection
 * signed on a phone, open until its run is cancelled. A name of its own: "resume" always means that the run goes on.
 */
export async function closeResume(tx: Pick<Prisma.TransactionClient, "activityLog">, approvalId: string, tenantId: string, outcome: string,
  kind: "resume" | "cancel" = "resume") {
  const mark = await tx.activityLog.findFirst({
    where: { tenantId, resource: "approval", resourceId: approvalId, details: { path: [kind], equals: RESUME_OPEN } },
    select: { id: true, details: true },
  });
  if (!mark) return;
  await tx.activityLog.updateMany({ where: { id: mark.id, tenantId },
    data: { details: { ...(mark.details as Prisma.JsonObject), [kind]: outcome } } });
}

type MarkTx = Pick<Prisma.TransactionClient, "activityLog" | "approval">;

/** The open marks of a run, found through its decided approvals. */
async function runMarks(tx: MarkTx, runId: string, tenantId: string) {
  const decided = await tx.approval.findMany({
    where: { runId, status: { in: ["APPROVED", "REJECTED"] }, run: { pipeline: { company: { tenantId } } } }, select: { id: true },
  });
  if (!decided.length) return [];
  return tx.activityLog.findMany({
    where: { tenantId, resource: "approval", resourceId: { in: decided.map((a) => a.id) }, details: { path: ["resume"], equals: RESUME_OPEN } },
    select: { id: true, details: true, resourceId: true },
  });
}

/** The run was started just now: the sweeper gives whoever did it RESUME_GRACE_MS to queue the job. */
export const stampResume = (tx: Pick<MarkTx, "activityLog">, mark: { id: string; details: Prisma.JsonValue }, tenantId: string, now: number) =>
  tx.activityLog.updateMany({ where: { id: mark.id, tenantId },
    data: { details: { ...(mark.details as Prisma.JsonObject), resumedAt: new Date(now).toISOString() } } });

/**
 * Somebody else continues the run (resume, retry, takeover, a closed review) and queues a job of their own. Call in
 * the transaction that starts the run. The marks stay open until that job is queued (closeRunResumes): if it is
 * refused, or the process dies first, the sweeper still finds the run.
 */
export async function holdRunResumes(tx: MarkTx, runId: string, tenantId: string): Promise<void> {
  for (const mark of await runMarks(tx, runId, tenantId)) await stampResume(tx, mark, tenantId, Date.now());
}

/** After the other starter's job is in the queue. Never throws: a mark that stays open is closed by the sweeper. */
export async function closeRunResumes(runId: string, tenantId: string): Promise<void> {
  try {
    await tenantTx(async (tx) => {
      for (const mark of await runMarks(tx, runId, tenantId)) await closeResume(tx, mark.resourceId!, tenantId, "continued_otherwise");
    });
  } catch (err) {
    logger.warn({ runId, err: (err as Error)?.name }, "Resume marks could not be closed");
  }
}

/** Queues the one job of this approval and closes its mark. Throws QueueTimeoutError when the queue is silent. */
export async function enqueueResume(runId: string, approvalId: string, tenantId: string): Promise<void> {
  await withinQueueTime(enqueueRun(runId, { jobId: resumeJobId(approvalId) }));
  // The job is in the queue. A mark that stays open is closed by the sweeper, which finds the job first.
  await tenantTx((tx) => closeResume(tx, approvalId, tenantId, "queued")).catch((err) =>
    logger.warn({ runId, approvalId, err: (err as Error)?.name }, "Resume mark could not be closed"));
}
