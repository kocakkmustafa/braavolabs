import { createHash } from "node:crypto";
import type { JobAlert } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { memberCompany } from "../../lib/company-scope";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { logger } from "../../lib/logger";
import { sendJobAlert } from "../../services/push";
import { bucketWhere, jobStaleAfterMs } from "../run/job-bucket-query";
import { STUCK_WINDOW_MS } from "./waiting";

function waiting(now: Date) {
  return {
    AND: [bucketWhere("stuck", now, jobStaleAfterMs())],
    updatedAt: { gte: new Date(+now - STUCK_WINDOW_MS), lte: now },
  };
}

// Reconcile from Postgres on every pass, including after a missed tick or restart.
// Legacy runs may lack denormalized tenantId. Always traverse the actual company.
export async function queueAlerts(tenantId: string) {
  const now = new Date();
  let after = "";
  for (;;) {
    const runs = await prisma.run.findMany({
      where: { ...waiting(now), id: { gt: after }, ownerUserId: { not: null },
        OR: [{ tenantId }, { tenantId: null }], pipeline: { company: { tenantId } } },
      select: { id: true, ownerUserId: true, updatedAt: true, pipeline: { select: { companyId: true } } },
      orderBy: { id: "asc" }, take: 200,
    });
    if (!runs.length) break;
    after = runs[runs.length - 1]!.id;
    const members = await prisma.companyMember.findMany({
      where: { tenantId, userId: { in: runs.map(r => r.ownerUserId!) },
        user: { tenantId, notificationPref: { runs: true } } },
      select: { companyId: true, userId: true },
    });
    const data = runs.flatMap(r => {
      const ownerId = r.ownerUserId!;
      if (!members.some(m => m.userId === ownerId && m.companyId === r.pipeline.companyId)) return [];
      const id = createHash("sha256").update(JSON.stringify([tenantId, r.id, ownerId, r.updatedAt])).digest("hex");
      return [{ id, tenantId, runId: r.id, ownerId, version: r.updatedAt, dueAt: now }];
    });
    if (data.length) await prisma.jobAlert.createMany({ data, skipDuplicates: true });
  }
  await prisma.jobAlert.deleteMany({ where: { tenantId, version: { lt: new Date(+now - 7 * STUCK_WINDOW_MS) } } });
}

async function current(a: JobAlert) {
  const { tenantId, ownerId: userId } = a;
  const now = new Date();
  return !!await prisma.run.findFirst({
    where: {
      ...waiting(now), id: a.runId, ownerUserId: userId,
      OR: [{ tenantId }, { tenantId: null }],
      updatedAt: { ...waiting(now).updatedAt, equals: a.version },
      pipeline: { company: memberCompany({ tenantId, userId }) },
    }, select: { id: true },
  }) && !!await prisma.user.findFirst({
    where: { id: userId, tenantId, notificationPref: { runs: true } }, select: { id: true },
  });
}

// At-least-once. An ambiguous network result or a crash after acceptance can
// duplicate an alert. A ticket is not a handset receipt.
export async function drainAlerts(tenantId: string, send = sendJobAlert) {
  const batch = await prisma.jobAlert.findMany({
    where: { tenantId, dueAt: { lte: new Date() } }, take: 50, orderBy: [{ dueAt: "asc" }, { id: "asc" }],
  });
  for (const a of batch) {
    const key = { tenantId, id: a.id };
    const lease = new Date(Date.now() + 60_000);
    const claim = await prisma.jobAlert.updateMany({
      where: { ...key, attempts: a.attempts, dueAt: { lte: new Date() } },
      data: { attempts: { increment: 1 }, dueAt: lease, outcome: "sending" },
    });
    if (!claim.count) continue;
    const attempts = a.attempts + 1;
    const fence = { ...key, attempts, dueAt: lease };
    const valid = async () => await current(a) && Date.now() < +lease &&
      !!await prisma.jobAlert.findFirst({ where: fence, select: { id: true } });
    let outcome = "retry";
    try {
      if (!await current(a)) outcome = "obsolete";
      else if (await send(a.ownerId, a.runId, valid)) outcome = "accepted";
    } catch {
      // Leave a retryable row. Never persist transport exceptions or tokens.
    }
    const dueAt = outcome === "retry" ? new Date(Date.now() + Math.min(900, 30 * 2 ** (attempts - 1)) * 1000) : null;
    await tenantTx(async tx => {
      const saved = await tx.jobAlert.updateMany({ where: fence, data: { outcome, dueAt } });
      if (saved.count) await tx.activityLog.create({ data: {
        tenantId, actor: "system", action: "job.alert", resource: "run", resourceId: a.runId,
        details: { outcome, attempts, delayMs: Date.now() - +a.version },
      } });
    });
  }
}

let timer: NodeJS.Timeout | undefined;
let active: Promise<void> | undefined;
export function initJobAlerts() {
  if (timer || process.env.JOB_ALERTS_ENABLED !== "true") return;
  const tick = () => {
    if (active) return;
    active = runWithoutTenant("cron:job-alerts", async () => {
      const tenants = await prisma.tenant.findMany({ select: { id: true } });
      for (const { id } of tenants) {
        await runWithTenant(id, async () => {
          await queueAlerts(id).catch(() => logger.warn("Job alert reconciliation failed"));
          await drainAlerts(id).catch(() => logger.warn("Job alert drain failed"));
        });
      }
    }).catch(() => logger.warn("Job alert sweep failed")).finally(() => { active = undefined; });
  };
  timer = setInterval(tick, 60_000);
  timer.unref();
  tick();
}

export async function stopJobAlerts() {
  clearInterval(timer);
  timer = undefined;
  await active;
}
