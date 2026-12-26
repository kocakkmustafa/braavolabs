/**
 * An enrollment that is ACTIVE while the queue holds no job for it: the process ended between a write and its job, a step failed
 * five times, the switch was off when it was due, or the queue lost its data. Nothing would ever be mailed for it.
 * The sweep queues the step again, or pauses it when it is too late; then a person may start it again. Rules: sequences.md.
 *
 * Nothing is sent twice: the job goes through every check of the runner, which claims a step in the database before it sends.
 */
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { getOutboundLegalConfig, isOutboundFeatureEnabled, missingEmailLegalConfig } from "../../lib/outbound-gates";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import { outreachQueue, scheduleStep } from "./sequence-runner";
import { sequenceSteps } from "./steps";

export const LOST_SWEEP_INTERVAL_MS = 15 * 60_000;
/** An enrollment changed less than this ago may still be on its way to the queue. */
export const LOST_GRACE_MS = 15 * 60_000;
/** A mail goes out at most this late by itself (as after a full daily number). Later a person decides. */
export const LOST_MAX_LATE_MS = 24 * 60 * 60_000;
/** The reason in `outreach.paused`; only this one can be resumed. */
export const JOB_LOST = "job_lost";
const PAGE = 1_000;
/** Each failure may have waited for the queue; the next sweep goes on. */
const MAX_FAILURES = 5;

type Enrollment = { id: string; currentStep: number; createdAt: Date; sequence: { steps: unknown } };

/** Enrollment ids that have a job. Read in the order a job moves, and the beginning once more: one that moved meanwhile is seen. */
async function queued(): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const type of ["delayed", "waiting", "prioritized", "paused", "active", "delayed", "waiting"] as const) {
    for (let start = 0; ; start += PAGE) {
      const page = await outreachQueue.getRanges([type], start, start + PAGE - 1);
      // `<enrollment>-<step>-<hour>`, see scheduleStep.
      for (const jobId of page) ids.add(jobId.split("-").slice(0, -2).join("-"));
      if (page.length < PAGE) break;
    }
  }
  return ids;
}

/** The step the runner has to be asked for, and since when. `dueAt` null = at once: it only closes what it began. */
async function nextStep(tenantId: string, row: Enrollment): Promise<{ step: number; dueAt: number | null }> {
  const steps = sequenceSteps(row.sequence.steps);
  const at = row.currentStep;
  if (!steps) return { step: at, dueAt: null }; // the runner pauses it: steps_unreadable
  let since = row.createdAt;
  if (at > 0) {
    const done = await prisma.activityLog.findFirst({
      where: {
        tenantId, resource: "outreach_enrollment", resourceId: row.id,
        action: { in: ["outreach.email_sent", "outreach.step_skipped"] }, details: { path: ["step"], equals: at - 1 },
      },
      select: { createdAt: true }, orderBy: { createdAt: "desc" },
    });
    // Claimed and not recorded: the runner decides about that step (delivery_uncertain), it never repeats the mail.
    if (!done) return { step: at - 1, dueAt: null };
    since = done.createdAt;
  }
  return { step: at, dueAt: at < steps.length ? since.getTime() + steps[at]!.delayMs : null };
}

const record = (db: Pick<Prisma.TransactionClient, "activityLog">, tenantId: string, id: string, action: string, details: Prisma.InputJsonObject, actor = "system") =>
  db.activityLog.create({ data: { tenantId, actor, action, resource: "outreach_enrollment", resourceId: id, details } });

export async function sweepLostSteps(opts: { tenantId?: string; now?: number } = {}): Promise<{ queued: number; paused: number }> {
  const result = { queued: 0, paused: 0 };
  // Off or not configured: the runner would only drop the job again.
  if (!isOutboundFeatureEnabled("outreach") || !isOutboundFeatureEnabled("email") || missingEmailLegalConfig(getOutboundLegalConfig()).length > 0) return result;
  const now = opts.now ?? Date.now();
  const quiet = { status: "ACTIVE" as const, updatedAt: { lt: new Date(now - LOST_GRACE_MS) } };

  const known = await queued();
  const lost: string[] = [];
  for (let after = ""; ; ) {
    const page: Array<{ id: string }> = await prisma.outreachEnrollment.findMany({
      where: { ...quiet, id: { gt: after }, sequence: { company: opts.tenantId ? { tenantId: opts.tenantId } : {} } },
      select: { id: true }, orderBy: { id: "asc" }, take: PAGE,
    });
    lost.push(...page.map((r) => r.id).filter((id) => !known.has(id)));
    if (page.length < PAGE) break;
    after = page.at(-1)!.id;
  }
  if (!lost.length) return result;
  // Asked again after the rows: a job that was queued in between counts.
  const since = await queued();
  let failures = 0;
  for (const id of lost.filter((l) => !since.has(l))) {
    try {
      const row = await prisma.outreachEnrollment.findFirst({
        where: { id, ...quiet, sequence: { company: opts.tenantId ? { tenantId: opts.tenantId } : {} } },
        select: { id: true, currentStep: true, createdAt: true, updatedAt: true,
          sequence: { select: { steps: true, company: { select: { tenantId: true } } } } },
      });
      if (!row) continue;
      const { tenantId } = row.sequence.company;
      await runWithTenant(tenantId, async () => {
        const { step, dueAt } = await nextStep(tenantId, row);
        const late = dueAt !== null && now - dueAt > LOST_MAX_LATE_MS;
        // Of two sweeps at once one goes on, and nothing that happened meanwhile is overwritten. It also starts the grace anew.
        const mine = await tenantTx(async (tx) => {
          const { count } = await tx.outreachEnrollment.updateMany({
            where: { id, status: "ACTIVE", currentStep: row.currentStep, updatedAt: row.updatedAt, sequence: { company: { tenantId } } },
            data: late ? { status: "PAUSED" } : { updatedAt: new Date() },
          });
          if (count === 1 && late) await record(tx, tenantId, id, "outreach.paused", { step, reason: JOB_LOST });
          return count === 1;
        });
        if (!mine) return;
        if (late) {
          result.paused++;
          return;
        }
        await scheduleStep({ tenantId, enrollmentId: id, step }, Math.max(0, (dueAt ?? now) - now), true);
        result.queued++;
        await record(prisma, tenantId, id, "outreach.requeued", { step, reason: JOB_LOST });
      });
    } catch (err) {
      logger.error({ err, enrollmentId: id }, "Outreach sweep: enrollment failed, going on with the rest");
      if (++failures >= MAX_FAILURES) break;
    }
  }
  if (result.queued || result.paused) logger.info(result, "Outreach sweep");
  return result;
}

/** A person starts an enrollment again that the sweep paused. Any other pause has a reason that is still true. */
export async function resumeLost(tenantId: string, actor: string, id: string): Promise<void> {
  const scope = { id, sequence: { company: { tenantId } } };
  const row = await prisma.outreachEnrollment.findFirst({
    where: scope, select: { id: true, status: true, currentStep: true, createdAt: true, sequence: { select: { steps: true } } },
  });
  if (!row) throw new AppError(404, "Enrollment not found");
  const last = await prisma.activityLog.findFirst({
    where: { tenantId, action: "outreach.paused", resource: "outreach_enrollment", resourceId: id },
    select: { details: true }, orderBy: { createdAt: "desc" },
  });
  const refused = () => new AppError(409, "This enrollment cannot be started again.", undefined, "ENROLLMENT_NOT_RESUMABLE");
  if (row.status !== "PAUSED" || (last?.details as { reason?: unknown } | null)?.reason !== JOB_LOST) throw refused();
  const { step } = await nextStep(tenantId, row);
  const move = (from: "PAUSED" | "ACTIVE", to: "PAUSED" | "ACTIVE", action: string, details: Prisma.InputJsonObject) => tenantTx(async (tx) => {
    const { count } = await tx.outreachEnrollment.updateMany({ where: { ...scope, status: from, currentStep: row.currentStep }, data: { status: to } });
    if (count === 1) await record(tx, tenantId, id, action, details, actor);
    return count === 1;
  });
  if (!await move("PAUSED", "ACTIVE", "outreach.resumed", { step })) throw refused();
  try {
    await scheduleStep({ tenantId, enrollmentId: id, step }, 0, true);
  } catch (err) {
    logger.error({ err, enrollmentId: id }, "Resumed outreach step could not be queued");
    // The job did arrive and has moved the enrollment already.
    if (!await move("ACTIVE", "PAUSED", "outreach.paused", { step, reason: JOB_LOST })) return;
    throw new AppError(503, "The sequence could not be started. Try again.", undefined, "OUTREACH_QUEUE_UNAVAILABLE");
  }
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function initLostStepSweeper(): void {
  if (timer) return;
  timer = setInterval(() => {
    if (running) return; // a read on a lost Redis connection waits for minutes
    running = true;
    runWithoutTenant("cron:outreach-lost-steps", () => sweepLostSteps())
      .catch((err) => logger.error({ err }, "Outreach sweep failed"))
      .finally(() => { running = false; });
  }, LOST_SWEEP_INTERVAL_MS);
  timer.unref();
}

export function stopLostStepSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
