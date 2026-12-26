/**
 * ENT-10: continues a run whose job was never queued after its last approval (the mark: resume-job.ts).
 *
 * Two ways a run gets here:
 *   WAITING_APPROVAL  the queue refused the job, and the decide handler put the run back. No approval is open
 *                     any more, so nobody would be asked again.
 *   RUNNING           the queue did not answer, or the process died after the decision was committed.
 *
 *  - A run that was stopped, paused or finished, or that waits for another approval, is left alone.
 *  - A RUNNING run is touched only after GRACE, counted from the decision or from the last start of the run
 *    (somebody may still be at work), and only when the queue shows no job of it. If the queue cannot be read
 *    completely nothing is queued.
 *  - A job of this approval in the queue, also a finished one, means that it arrived: what the run does now is
 *    that job's result (it may wait for a review), and BullMQ would swallow a second add with the same id.
 *  - One job: WAITING_APPROVAL to RUNNING happens under the run's row lock while the mark is still open. The step
 *    writes its time into the mark. A process that dies after it leaves a RUNNING run with an open mark: a later tick.
 *  - Whoever else continues the run writes the time into its marks (holdRunResumes) and closes them once the job is queued.
 *  - A decision older than MAX_AGE is not looked at: a job that begins days later would surprise its owner.
 *    The run can still be resumed by hand.
 *  - Nothing is sent to a connected platform here. If the process died before an approved control was sent, it is
 *    not sent any more; the agent gets no result for it and has to ask again.
 */
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { hasGate } from "../approval/open-gate";
import { runQueue } from "../../lib/queue";
import type { JobState } from "./job-state";
import { lockApproval, lockRun } from "./lock";
import { scanLiveRunIds } from "./pending-sweeper";
import { closeResume, enqueueResume, QueueTimeoutError, RESUME_OPEN, resumeJobId, stampResume, withinQueueTime } from "./resume-job";
import { assertTransitioned, resumeToRunning, revertRunAfterEnqueueFailure } from "./resume";
import { approvalsWait } from "../approval/wait-switch";
import { isBudgetRefusal } from "../spend-cap/run-budget";
import { batchOf, RESUME_MAX_AGE_MS, RESUME_SWEEP_BATCH, RESUME_SWEEP_INTERVAL_MS } from "./sweep-batch";
import { transitionRun } from "./transition";

export { RESUME_MAX_AGE_MS };
/** The newest ones, and with APPROVALS_WAIT also the older ones in turn: a run that waits for days keeps its mark. */
const inTurn = <T>(newestFirst: T[], now: number): T[] => approvalsWait() ? batchOf(newestFirst, now) : newestFirst.slice(0, RESUME_SWEEP_BATCH);
/** Longer than a control and the queueing after it can take. */
export const RESUME_GRACE_MS = 2 * 60_000;
/** Reading the list of live jobs may take longer than one add. */
const SCAN_ANSWER_MS = 10_000;
/** Decided approvals of live runs that are searched for an open mark in one tick. */
const SCAN = 2_000;

export interface ResumeSweepResult { resumed: number; closed: number; failed: number }

const openMark = (db: Pick<Prisma.TransactionClient, "activityLog">, approvalId: string, tenantId: string) =>
  db.activityLog.findFirst({ where: { tenantId, resource: "approval", resourceId: approvalId, details: { path: ["resume"], equals: RESUME_OPEN } },
    select: { id: true, details: true } });

/**
 * Moves a waiting run to RUNNING. "gated": it waits for another approval, whose own decision continues it.
 * null: it no longer waits. The mark then stays open, because another process may be queueing the job just now.
 */
async function take(runId: string, approvalId: string, tenantId: string, now: number): Promise<JobState | "gated" | null> {
  return tenantTx(async (tx) => {
    await lockRun(tx, runId, tenantId);
    const scope = { pipeline: { company: { tenantId } } };
    const run = await tx.run.findFirst({ where: { id: runId, ...scope }, select: { status: true } });
    if (run?.status !== "WAITING_APPROVAL") return null;
    if (await hasGate(tx, { runId, status: "PENDING", type: { not: "HANDOFF" }, run: scope })) return "gated";
    const mark = await openMark(tx, approvalId, tenantId);
    if (!mark) return null;
    const { from } = await resumeToRunning(tx, runId, tenantId, { rejectIfAlreadyRunning: true });
    await stampResume(tx, mark, tenantId, now);
    return from;
  });
}

export async function sweepLostResumes(opts: { now?: number; tenantId?: string } = {}): Promise<ResumeSweepResult> {
  const now = opts.now ?? Date.now();
  const result: ResumeSweepResult = { resumed: 0, closed: 0, failed: 0 };
  // From the live runs to the marks: activity_log has no index that finds an open mark by itself.
  const decided = await prisma.approval.findMany({
    where: { decidedAt: { gte: new Date(now - RESUME_MAX_AGE_MS) }, status: { in: ["APPROVED", "REJECTED"] }, type: { not: "HANDOFF" },
      run: { status: { in: ["RUNNING", "WAITING_APPROVAL"] }, pipeline: { company: opts.tenantId ? { tenantId: opts.tenantId } : {} } } },
    select: { id: true, runId: true, decidedAt: true, run: { select: { status: true, pipeline: { select: { company: { select: { tenantId: true } } } } } } },
    orderBy: { decidedAt: "desc" }, take: SCAN,
  });
  if (!decided.length) return result;
  if (decided.length === SCAN) logger.warn({ scan: SCAN }, "Approval resume sweeper: older decisions of live runs were not searched");
  const byId = new Map(decided.map((a) => [a.id, a]));
  const marks = inTurn(await prisma.activityLog.findMany({
    where: { resource: "approval", resourceId: { in: [...byId.keys()] }, details: { path: ["resume"], equals: RESUME_OPEN },
      ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) },
    select: { tenantId: true, resourceId: true, details: true },
    orderBy: { createdAt: "desc" }, take: SCAN,
  }), now);

  // Read once per tick and only when a RUNNING run needs it.
  let live: Awaited<ReturnType<typeof scanLiveRunIds>> | undefined;
  for (const { tenantId, resourceId, details } of marks) {
    const approval = byId.get(resourceId ?? "");
    if (!approval || approval.run.pipeline?.company.tenantId !== tenantId) continue;
    const { id: approvalId, runId } = approval;
    const close = async (outcome: string) => {
      await tenantTx((tx) => closeResume(tx, approvalId, tenantId, outcome));
      result.closed++;
    };
    try {
      await runWithTenant(tenantId, async () => {
        let from: JobState | null = null;
        if (approval.run.status === "RUNNING") {
          const resumedAt = Date.parse(String((details as { resumedAt?: unknown } | null)?.resumedAt));
          if (now - Math.max(approval.decidedAt!.getTime(), resumedAt || 0) < RESUME_GRACE_MS) return;
          if (await withinQueueTime(runQueue.getJob(resumeJobId(approvalId)))) return close("queued");
          live ??= await withinQueueTime(scanLiveRunIds(), SCAN_ANSWER_MS);
          if (live.ids.has(runId)) return close("queued");
          if (!live.complete) return;
          const still = await prisma.run.findFirst({ where: { id: runId, status: "RUNNING", pipeline: { company: { tenantId } } }, select: { id: true } });
          if (!still || !(await tenantTx((tx) => openMark(tx, approvalId, tenantId)))) return;
        } else {
          // OTO-02: a signature on the phone is committed before its run goes on and its order is sent.
          if ((details as { channel?: unknown } | null)?.channel === "phone" && now - approval.decidedAt!.getTime() < RESUME_GRACE_MS) return;
          if (await withinQueueTime(runQueue.getJob(resumeJobId(approvalId)))) return close("queued");
          const taken = await take(runId, approvalId, tenantId, now);
          if (taken === "gated") return close("not_waiting");
          if (!taken) return;
          from = taken;
        }
        try {
          await enqueueResume(runId, approvalId, tenantId);
          live?.ids.add(runId);
        } catch (err) {
          // Refused: back to waiting. Silent: the job may still arrive, so the run stays RUNNING. The mark stays open.
          if (from && !(err instanceof QueueTimeoutError)) await tenantTx((tx) => revertRunAfterEnqueueFailure(tx, runId, tenantId, from!));
          throw err;
        }
        result.resumed++;
      });
    } catch (err) {
      // OTO-02: signed on the phone, not sent yet and no budget for the run: the control is asked again (phone-control.ts).
      if (isBudgetRefusal(err) && (details as { channel?: unknown } | null)?.channel === "phone" &&
          await runWithTenant(tenantId, async () => (await import("../approval/phone-control")).reopenControl(tenantId, approvalId, runId)).catch(() => false)) {
        result.closed++;
        continue;
      }
      result.failed++;
      logger.warn({ runId, err: (err as Error)?.name }, "Approval resume sweeper: run could not be continued, next tick tries again");
      if (err instanceof QueueTimeoutError) break; // the queue is silent: do not wait for it once per run
    }
  }
  if (result.resumed || result.failed) logger.info(result, "Approval resume sweeper tick");
  return result;
}

/**
 * OTO-02: a rejection signed on a phone is committed before its run is cancelled. What a process that died in between
 * left behind is cancelled here, as the decide route does it at once, also when a step beside it asked something since.
 * A run that a person continued since is left alone: every pickup of a run rewrites its start. Returns how many runs were cancelled.
 */
export async function sweepLostRejections(opts: { now?: number; tenantId?: string } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  const rejected = await prisma.approval.findMany({
    where: { decidedAt: { gte: new Date(now - RESUME_MAX_AGE_MS), lt: new Date(now - RESUME_GRACE_MS) }, status: "REJECTED", type: "EXTERNAL_CONTROL",
      run: { status: "WAITING_APPROVAL", pipeline: { company: opts.tenantId ? { tenantId: opts.tenantId } : {} } } },
    select: { id: true, runId: true, decidedAt: true, run: { select: { pipeline: { select: { company: { select: { tenantId: true } } } } } } },
    orderBy: { decidedAt: "desc" }, take: SCAN,
  });
  let cancelled = 0;
  for (const { id, runId, decidedAt, run } of inTurn(rejected, now)) {
    const tenantId = run.pipeline?.company.tenantId;
    if (!tenantId) continue;
    try {
      cancelled += await runWithTenant(tenantId, () => tenantTx(async (tx) => {
        // Approval first, then run: the order of every decision.
        await lockApproval(tx, id, tenantId);
        await lockRun(tx, runId, tenantId);
        const scope = { pipeline: { company: { tenantId } } };
        const mark = await tx.activityLog.findFirst({ where: { tenantId, resource: "approval", resourceId: id,
          details: { path: ["cancel"], equals: RESUME_OPEN } }, select: { id: true } });
        const still = await tx.run.findFirst({ where: { id: runId, status: "WAITING_APPROVAL", ...scope }, select: { startedAt: true } });
        if (!mark || !still) return 0;
        const wentOn = !!still.startedAt && still.startedAt > decidedAt!;
        if (!wentOn) assertTransitioned(await transitionRun(tx, runId, "CANCELLED", { tenantId, onlyIfStatus: ["WAITING_APPROVAL"], extra: { completedAt: new Date() } }),
          { status: 409, message: "Run cannot be cancelled from its current state" });
        await closeResume(tx, id, tenantId, wentOn ? "not_waiting" : "swept", "cancel");
        return wentOn ? 0 : 1;
      }));
    } catch (err) {
      logger.warn({ runId, err: (err as Error)?.name }, "Rejected on the phone: run could not be cancelled, next tick tries again");
    }
  }
  return cancelled;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function initApprovalResumeSweeper(): void {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runWithoutTenant("cron:approval-resume-sweeper", async () => { await sweepLostResumes(); await sweepLostRejections(); })
      .catch((err) => logger.error({ err: (err as Error)?.name }, "Approval resume sweeper tick failed"))
      .finally(() => { running = false; });
  }, RESUME_SWEEP_INTERVAL_MS);
  timer.unref();
}

export function stopApprovalResumeSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
