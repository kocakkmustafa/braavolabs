/**
 * ENT-10: continues a run whose queueing failed after its last approval.
 *
 * The decision is final and committed before the job is queued. If the queue does not answer, the
 * decide handler puts the run back to WAITING_APPROVAL; no approval is open any more, so nobody would
 * be asked again and the run would wait until someone resumes it by hand. In the same transaction the
 * handler writes a mark (activity_log, RESUME_LOST, details.open). This sweeper reads the open marks and
 * does what the decision would have done: run to RUNNING, then one job.
 *
 *  - Only a run that still waits and has no open approval is moved. A run that was stopped, paused,
 *    resumed or parked on a new approval meanwhile is left alone and its mark is closed.
 *  - One job: the change to RUNNING is made under the run's row lock after a fresh read, so of two
 *    processes only one goes on to queue.
 *  - The queue fails again: the run goes back to waiting and the mark stays open for the next tick.
 *  - A mark older than MAX_AGE is closed without a start: a job that begins days later would surprise
 *    its owner. The run can still be resumed by hand.
 *  - Nothing is sent to a connected platform here; the control of the approval was handled before.
 */
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { hasGate } from "../approval/open-gate";
import { enqueueRun } from "../pipeline/runner";
import type { JobState } from "./job-state";
import { lockRun } from "./lock";
import { resumeToRunning, revertRunAfterEnqueueFailure } from "./resume";

export const RESUME_LOST = "run.approval_resume_lost";
export const RESUME_SWEEP_INTERVAL_MS = 60_000;
export const RESUME_MAX_AGE_MS = 24 * 60 * 60_000;
export const RESUME_SWEEP_BATCH = 50;

export interface ResumeSweepResult { resumed: number; closed: number; failed: number }

type Mark = { id: string; tenantId: string; resourceId: string | null; details: unknown; createdAt: Date };

/** `outcome` stays on the row for the audit trail. */
async function closeMark(mark: Mark, outcome: string): Promise<void> {
  await prisma.activityLog.updateMany({
    where: { id: mark.id, tenantId: mark.tenantId, action: RESUME_LOST },
    data: { details: { ...(mark.details as Record<string, string>), open: false, outcome } },
  });
}

/** Moves the run to RUNNING, or returns null when it no longer waits for this resume. */
async function take(runId: string, tenantId: string): Promise<JobState | null> {
  return tenantTx(async (tx) => {
    await lockRun(tx, runId, tenantId);
    const scope = { pipeline: { company: { tenantId } } };
    const run = await tx.run.findFirst({ where: { id: runId, ...scope }, select: { status: true } });
    if (run?.status !== "WAITING_APPROVAL") return null;
    if (await hasGate(tx, { runId, status: "PENDING", type: { not: "HANDOFF" }, run: scope })) return null;
    return (await resumeToRunning(tx, runId, tenantId, { rejectIfAlreadyRunning: true })).from;
  });
}

export async function sweepLostResumes(opts: { now?: number; tenantId?: string } = {}): Promise<ResumeSweepResult> {
  const now = opts.now ?? Date.now();
  const result: ResumeSweepResult = { resumed: 0, closed: 0, failed: 0 };
  const marks: Mark[] = await prisma.activityLog.findMany({
    where: { action: RESUME_LOST, resource: "run", details: { path: ["open"], equals: true },
      ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) },
    select: { id: true, tenantId: true, resourceId: true, details: true, createdAt: true },
    // Newest first: marks that keep failing cannot hold back a run that was just approved.
    orderBy: { createdAt: "desc" }, take: RESUME_SWEEP_BATCH,
  });
  for (const mark of marks) {
    const { tenantId, resourceId: runId } = mark;
    try {
      await runWithTenant(tenantId, async () => {
        const expired = now - mark.createdAt.getTime() > RESUME_MAX_AGE_MS;
        const from = runId && !expired ? await take(runId, tenantId) : null;
        if (!runId || !from) {
          await closeMark(mark, expired ? "too_old" : "not_waiting");
          result.closed++;
          return;
        }
        try {
          await enqueueRun(runId);
        } catch (err) {
          await tenantTx((tx) => revertRunAfterEnqueueFailure(tx, runId, tenantId, from));
          throw err;
        }
        result.resumed++;
        await closeMark(mark, "resumed");
      });
    } catch (err) {
      result.failed++;
      logger.warn({ runId, err: (err as Error)?.name }, "Approval resume sweeper: run could not be continued, next tick tries again");
    }
  }
  if (result.resumed || result.failed) logger.info(result, "Approval resume sweeper tick");
  return result;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function initApprovalResumeSweeper(): void {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runWithoutTenant("cron:approval-resume-sweeper", () => sweepLostResumes())
      .catch((err) => logger.error({ err: (err as Error)?.name }, "Approval resume sweeper tick failed"))
      .finally(() => { running = false; });
  }, RESUME_SWEEP_INTERVAL_MS);
  timer.unref();
}

export function stopApprovalResumeSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
