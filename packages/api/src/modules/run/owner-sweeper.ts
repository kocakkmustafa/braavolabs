// GUV-03: a run whose worker is gone and that no job will pick up is queued again. See run-owner.md.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { publishRunEvent } from "../../lib/runEvents";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { enqueueRun } from "../pipeline/runner";
import { nonExecutableRun } from "./anchor-run";
import { clearFinishedSweepJob, scanLiveRunIds, sweepJobId } from "./pending-sweeper";
import { endOrphan, runSingleOwnerEnabled } from "./run-owner";

export const OWNER_SWEEP_INTERVAL_MS = 60_000;
/** Nobody owned or changed the run for this long. Longer than the gap between a decision and its job. */
export const OWNER_SWEEP_GRACE_MS = 2 * 60_000;
export const OWNER_SWEEP_MAX = 3;
const BATCH = 50;

export const RUN_ORPHANED =
  "The worker of this run stopped and it could not be continued after several tries. Start it again.";

/**
 * Only runs a worker owned once (owner_fence > 0): a run without a job by design (an approval anchor, an action on the owner's
 * computer) and one from before the switch never are. PENDING belongs to the pending sweeper; WAITING_APPROVAL and PAUSED wait
 * for a person, and so does a RUNNING run with an open approval.
 */
const abandoned = (before: Date): Prisma.RunWhereInput => ({
  status: "RUNNING", completedAt: null, ownerFence: { gt: 0 }, updatedAt: { lt: before },
  OR: [{ ownerUntil: null }, { ownerUntil: { lt: before } }],
  approvals: { none: { status: "PENDING" } },
});

export async function sweepAbandonedRuns(opts: { tenantId?: string; now?: number } = {}): Promise<{ requeued: number; ended: number }> {
  const result = { requeued: 0, ended: 0 };
  if (!runSingleOwnerEnabled()) return result;
  const before = new Date((opts.now ?? Date.now()) - OWNER_SWEEP_GRACE_MS);
  const rows = await prisma.run.findMany({
    where: { ...abandoned(before), pipeline: { company: opts.tenantId ? { tenantId: opts.tenantId } : {} } },
    select: { id: true, ownerFence: true, ownerSweeps: true, pipeline: { select: { company: { select: { tenantId: true } } } } },
    orderBy: { updatedAt: "asc" }, take: BATCH,
  });
  const runs = rows.filter((r) => !nonExecutableRun(r.id));
  if (!runs.length) return result;
  // Read after the runs: a job queued in between is seen, and one that ended in between left its run changed.
  const live = await scanLiveRunIds();
  if (!live.complete) return result;
  for (const run of runs) {
    if (live.ids.has(run.id)) continue;
    const tenantId = run.pipeline.company.tenantId;
    try {
      await runWithTenant(tenantId, async () => {
        if (run.ownerSweeps >= OWNER_SWEEP_MAX) {
          const costUsd = await endOrphan(tenantId, run.id, run.ownerFence, abandoned(before), RUN_ORPHANED);
          if (costUsd === null) return;
          result.ended++;
          await publishRunEvent(run.id, { type: "RUN_FAILED", error: RUN_ORPHANED, costUsd });
          return;
        }
        // Of two sweeps at once one counts and queues. It also starts the grace anew (updated_at).
        const { count } = await prisma.run.updateMany({
          where: { ...abandoned(before), id: run.id, ownerFence: run.ownerFence, ownerSweeps: run.ownerSweeps, pipeline: { company: { tenantId } } },
          data: { ownerSweeps: { increment: 1 } },
        });
        if (count !== 1) return;
        await clearFinishedSweepJob(run.id);
        await enqueueRun(run.id, { jobId: sweepJobId(run.id) });
        result.requeued++;
        await prisma.activityLog.create({ data: {
          tenantId, actor: "system", action: "run.owner_requeued", resource: "run", resourceId: run.id, details: { sweep: run.ownerSweeps + 1 },
        } });
      });
    } catch (err) {
      logger.error({ runId: run.id, err }, "Owner sweep: run failed, going on with the rest");
    }
  }
  if (result.requeued || result.ended) logger.info(result, "Owner sweep");
  return result;
}

let timer: NodeJS.Timeout | null = null;

export function initOwnerSweeper(): void {
  if (timer) return;
  timer = setInterval(() => {
    runWithoutTenant("cron:owner-sweeper", () => sweepAbandonedRuns()).catch((err) => logger.error({ err }, "Owner sweep failed"));
  }, OWNER_SWEEP_INTERVAL_MS);
  timer.unref();
}

export function stopOwnerSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
