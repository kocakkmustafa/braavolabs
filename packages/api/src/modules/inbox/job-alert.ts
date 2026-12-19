import { createHash } from "node:crypto";
import type { JobAlert, Prisma, Run } from "@prisma/client";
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
    updatedAt: { gte: new Date(+now - STUCK_WINDOW_MS), lte: new Date(+now + 1000) },
  };
}

const identity = {
  id: true, ownerUserId: true, startedAt: true, retryCount: true, state: true, status: true, heartbeatAt: true,
} as const;

// Metadata-only updates must not resend the same incident.
function incident(tenantId: string, r: Pick<Run, keyof typeof identity>) {
  const state = r.state ?? r.status;
  return createHash("sha256").update(JSON.stringify([
    tenantId, r.id, r.ownerUserId, r.startedAt, r.retryCount, state, state === "RUNNING" ? r.heartbeatAt : null,
  ])).digest("hex");
}

let stopping = false;

// Reconcile from Postgres on every pass, including after a missed tick or restart.
// Legacy runs may lack denormalized tenantId. Always traverse the actual company.
export async function queueAlerts(tenantId: string) {
  const now = new Date();
  let after = "";
  while (!stopping) {
    const runs = await prisma.run.findMany({
      where: { ...waiting(now), id: { gt: after }, ownerUserId: { not: null },
        OR: [{ tenantId }, { tenantId: null }], pipeline: { company: { tenantId } } },
      select: { ...identity, updatedAt: true, pipeline: { select: { companyId: true } } },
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
      const id = incident(tenantId, r);
      return [{ id, tenantId, runId: r.id, ownerId, version: r.updatedAt, dueAt: now }];
    });
    if (data.length) await prisma.jobAlert.createMany({ data, skipDuplicates: true });
  }
  await prisma.jobAlert.deleteMany({ where: { tenantId, dueAt: null, version: { lt: new Date(+now - 7 * STUCK_WINDOW_MS) } } });
}

async function current(a: JobAlert, db: Pick<Prisma.TransactionClient, "run" | "user">) {
  const { tenantId, ownerId: userId } = a;
  const now = new Date();
  const run = await db.run.findFirst({
    where: {
      ...waiting(now), id: a.runId, ownerUserId: userId,
      OR: [{ tenantId }, { tenantId: null }],
      pipeline: { company: memberCompany({ tenantId, userId }) },
    }, select: identity,
  });
  return !!run && incident(tenantId, run) === a.id && !!await db.user.findFirst({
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
    if (stopping) break;
    const key = { tenantId, id: a.id };
    const lease = new Date(Date.now() + 60_000);
    const claim = await prisma.jobAlert.updateMany({
      where: { ...key, attempts: a.attempts, dueAt: { lte: new Date() } },
      data: { attempts: { increment: 1 }, dueAt: lease, outcome: "sending" },
    });
    if (!claim.count) continue;
    const attempts = a.attempts + 1;
    const fence = { ...key, attempts, dueAt: lease };
    // Serialize revocation and reassignment with the bounded provider call.
    // Recheck the canonical bucket after locking, using the same connection.
    const valid = async (tx: Prisma.TransactionClient) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT a.id FROM job_alerts a
        JOIN runs r ON r.id = a.run_id AND r.owner_user_id = a.owner_id
        JOIN pipelines p ON p.id = r.pipeline_id
        JOIN companies c ON c.id = p.company_id AND c.tenant_id = a.tenant_id
        JOIN company_members m ON m.company_id = c.id AND m.tenant_id = c.tenant_id AND m.user_id = a.owner_id
        JOIN users u ON u.id = m.user_id AND u.tenant_id = a.tenant_id
        JOIN notification_prefs n ON n.user_id = u.id AND n.runs
        WHERE a.id = ${a.id} AND a.tenant_id = ${tenantId} AND a.owner_id = ${a.ownerId}
          AND a.run_id = ${a.runId} AND a.attempts = ${attempts} AND a.due_at = (${lease}::timestamptz AT TIME ZONE 'UTC')
        FOR SHARE OF a,r,p,c,m,u,n`;
      return locked.length === 1 && await current(a, tx) && Date.now() < +lease && !stopping;
    };
    let outcome = "retry";
    try {
      if (!await tenantTx(tx => current(a, tx))) outcome = "obsolete";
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
  stopping = false;
  const tick = () => {
    if (active) return;
    active = runWithoutTenant("cron:job-alerts", async () => {
      const tenants = await prisma.tenant.findMany({ select: { id: true } });
      for (const { id } of tenants) {
        if (stopping) break;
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
  stopping = true;
  clearInterval(timer);
  timer = undefined;
  await active;
}
