/**
 * YENI-49 / BRA-211b: orphaned RUNNING run sweeper.
 *
 * A worker that dies mid-run leaves the run RUNNING with a heartbeat that stops advancing and no live job. This
 * sweeper finds RUNNING runs whose heartbeat is stale (or missing) AND whose row has not been updated for the same
 * threshold (`ownerStaleMs()`, the one threshold the job runner uses), takes the ownership with the same atomic claim
 * the runner uses, and then runs the existing recovery path (`recoverCrashedRun`): retry allowance left -> the run is
 * put back on the queue; exhausted -> FAILED `retries_exhausted`.
 *
 *  - A fresh run is never touched (candidate query), and the claim re-checks staleness on the database clock.
 *  - Two sweepers at once: the first claim lands, the second sees a fresh owner (count 0) and skips: one recovery.
 *  - Independent of JOB_STATE_DUAL_WRITE: with the flag off there is no retry counter, so a stale run is simply re-queued
 *    (the pre-ownership stall behaviour); with it on, `recoverCrashedRun` applies the retry allowance.
 *  - The sweeper's claim never refreshes heartbeat_at, so an orphan is not made to look alive.
 *  - A run that a live job already carries in the queue is not queued a second time.
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runQueue } from "../../lib/queue";
import { publishRunEvent } from "../../lib/runEvents";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { enqueueRun } from "../pipeline/runner";
import { recoverCrashedRun } from "./crash-recovery";
import { parseJobBudget } from "./job-budget";
import { newOwnerId, claimRunOwnership, releaseRunOwnership, ownerStaleMs } from "./run-ownership";
import { isJobStateDualWriteEnabled } from "./transition";

export const ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;
export const ORPHAN_SWEEP_BATCH = 50;
const LIVE_SCAN_LIMIT = 5_000;

export interface OrphanSweepResult {
  scanned: number;
  requeued: number;
  failed: number;
  /** Claim lost (a live owner / another sweeper) or the run changed: nothing was written. */
  skipped: number;
  errors: number;
}

export interface OrphanSweepOptions {
  tenantId?: string;
  now?: number;
  staleMs?: number;
  dualWrite?: boolean;
}

async function liveJobRunIds(limit: number): Promise<{ ids: Set<string>; scanned: number }> {
  const jobs = await runQueue.getJobs(["waiting", "active", "delayed", "prioritized"], 0, limit - 1);
  const ids = new Set<string>();
  for (const j of jobs) {
    const id = (j?.data as { runId?: string } | undefined)?.runId;
    if (id) ids.add(id);
  }
  return { ids, scanned: jobs.length };
}

export async function sweepOrphanedRuns(opts: OrphanSweepOptions = {}): Promise<OrphanSweepResult> {
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? ownerStaleMs();
  const dual = opts.dualWrite ?? isJobStateDualWriteEnabled();
  const result: OrphanSweepResult = { scanned: 0, requeued: 0, failed: 0, skipped: 0, errors: 0 };
  const cutoff = new Date(now - staleMs);

  const candidates = await prisma.run.findMany({
    where: {
      status: "RUNNING",
      updatedAt: { lt: cutoff },
      OR: [{ heartbeatAt: null }, { heartbeatAt: { lt: cutoff } }],
      pipeline: { company: opts.tenantId ? { tenantId: opts.tenantId } : {} },
    },
    select: { id: true, costUsd: true, jobBudget: true, pipeline: { select: { company: { select: { tenantId: true } } } } },
    orderBy: { updatedAt: "asc" },
    take: ORPHAN_SWEEP_BATCH,
  });
  result.scanned = candidates.length;

  // Refresh for each claim, with a shared scan budget. A queue snapshot from
  // the previous run cannot rule out a newly enqueued resume or retry.
  let remaining = LIVE_SCAN_LIMIT;
  let lastScan = 0;
  const sweeperId = newOwnerId();

  for (const run of candidates) {
    // Claiming moves updatedAt forward. Avoid delaying recovery by another stale
    // interval if even the last queue size would exhaust this tick's budget.
    if (remaining <= lastScan) { result.skipped++; continue; }
    const tenantId = run.pipeline?.company?.tenantId;
    if (!tenantId) {
      result.errors++;
      continue;
    }
    let claimed = false;
    try {
      // Same atomic claim as the runner: a fresh owner / a concurrent sweeper makes this count 0 (no write).
      // Sweeper mode: needs a stale heartbeat AND a stale row (even when the owner is NULL, so a second sweeper with an old
      // candidate list cannot take a run the first one just handled) and never refreshes heartbeat_at.
      if (!(await claimRunOwnership(run.id, tenantId, sweeperId, staleMs, { sweeper: true }))) {
        result.skipped++;
        continue;
      }
      claimed = true;
      // Live/deferred job check BEFORE any retry is spent: a run that already has a live job (or whose queue scan was
      // incomplete) is deferred untouched, so one crash never eats two allowances and maxRetries=1 never fakes retries_exhausted.
      const live = await liveJobRunIds(remaining);
      lastScan = live.scanned;
      remaining -= lastScan;
      if (live.ids.has(run.id) || remaining <= 0) {
        result.skipped++;
        continue;
      }
      const parsed = parseJobBudget((run as { jobBudget?: unknown }).jobBudget);
      const maxRetries = !parsed.ok ? 0 : (parsed.budget?.maxRetries ?? Number.MAX_SAFE_INTEGER);
      // Flag OFF: no retry counter exists; the old stall behaviour (re-queue) is the recovery, independent of the flag.
      const rec = dual
        ? await recoverCrashedRun(prisma, run.id, { tenantId, maxRetries, dualWrite: true, onlyIfOwner: sweeperId })
        : ({ action: "resumed", retryCount: 0 } as const);

      if (rec.action === "failed") {
        result.failed++;
        await prisma.activityLog
          .create({ data: { tenantId, actor: "system", action: "run.failed", resource: "run", resourceId: run.id, details: { reason: "retries_exhausted", maxRetries, via: "orphan_sweeper" } } })
          .catch((err: unknown) => logger.warn({ err, runId: run.id }, "Orphan sweeper: activity log failed (non-fatal)"));
        await publishRunEvent(run.id, { type: "RUN_FAILED", error: "Run crashed and the retry allowance is exhausted (retries_exhausted).", costUsd: Number(run.costUsd ?? 0) }).catch(() => undefined);
        continue;
      }
      if (rec.action !== "resumed") {
        result.skipped++;
        continue;
      }
      // Resumed (CAS won, retry consumed): give the run up and queue ONE job for it (no live job: checked above).
      const released = await releaseRunOwnership(run.id, tenantId, sweeperId);
      claimed = false;
      if (!released) {
        result.skipped++;
        continue;
      }
      await runWithTenant(tenantId, () => enqueueRun(run.id));
      result.requeued++;
    } catch (err) {
      result.errors++;
      logger.error({ err, runId: run.id }, "Orphan sweeper: run failed — continuing with the rest");
    } finally {
      if (claimed) {
        try {
          await releaseRunOwnership(run.id, tenantId, sweeperId);
        } catch (err) {
          result.errors++;
          logger.error({ err, runId: run.id }, "Orphan sweeper: failed to release ownership");
        }
      }
    }
  }
  if (result.requeued || result.failed || result.errors) logger.info(result, "Orphan sweeper tick");
  return result;
}

export function runOrphanSweep(opts: OrphanSweepOptions = {}): Promise<OrphanSweepResult> {
  return runWithoutTenant("cron:orphan-sweeper", () => sweepOrphanedRuns(opts));
}

let timer: NodeJS.Timeout | null = null;

export function initOrphanSweeper(): void {
  if (timer) return;
  timer = setInterval(() => {
    runOrphanSweep().catch((err) => logger.error({ err }, "Orphan sweeper tick failed"));
  }, ORPHAN_SWEEP_INTERVAL_MS);
  timer.unref();
}

export function stopOrphanSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
