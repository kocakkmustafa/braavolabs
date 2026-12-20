// AJS-03: delivery of budget threshold alerts, separate from their send.
// Design and gaps: scope-limits.md.
//
// Send: the spend store writes `budget.<scope>.<warn|exhausted>` and
// `budget.overrun` activity rows inside the winning reservation or settlement
// transaction (#685). A rolled-back reservation publishes nothing. That row is
// the alert; it is never marked delivered.
//
// Delivery (here): a separate, flag-gated drain (BUDGET_ALERT_DELIVERY, OFF by
// default) hands each committed alert to every current company admin (tenant
// role OWNER/ADMIN and company member) whose risk alerts are on, and records
// one `budget.alert.delivery` row per attempt and outcome. A failed or
// unconfirmed push never changes the alert or the spend state.
import type { ActivityLog, Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { logger } from "../../lib/logger";
import { sendBudgetAlert } from "../../services/push";

type Tx = Prisma.TransactionClient;
export type AlertLevel = "warn" | "limit";
export type Sender = (userId: string, runId: string, valid: (tx: Tx) => Promise<boolean>, level?: AlertLevel) => Promise<boolean>;

export const BUDGET_ALERT_ACTIONS = Object.freeze([
  "budget.company.warn", "budget.company.exhausted",
  "budget.project.warn", "budget.project.exhausted",
  "budget.agent.warn", "budget.agent.exhausted",
  "budget.overrun",
] as const);
export const DELIVERY_ACTION = "budget.alert.delivery";
/** Alerts older than this are not delivered any more (stale news). */
export const ALERT_WINDOW_MS = 7 * 24 * 3600_000;
export const MAX_ATTEMPTS = 5;
/** A `sending` row older than this belongs to a crashed attempt. */
export const LEASE_MS = 60_000;
const PAGE = 100;
const MAX_PAGES = 10;
const MAX_RECIPIENTS = 200;

export type Outcome = "sending" | "accepted" | "retry" | "obsolete" | "abandoned";
const FINAL: ReadonlySet<string> = new Set(["accepted", "obsolete", "abandoned"]);
type Attempt = { outcome: string; at: number };

export function backoffMs(attempts: number): number {
  return Math.min(900, 30 * 2 ** attempts) * 1000;
}

/**
 * Pure: what to do next for one alert and one recipient, from its delivery
 * rows (any order). `send` = claim a new attempt now.
 */
export function nextStep(rows: readonly Attempt[], now: number): "send" | "wait" | "done" | "abandon" {
  if (rows.some(r => FINAL.has(r.outcome))) return "done";
  const attempts = rows.filter(r => r.outcome === "sending").length;
  if (attempts === 0) return "send";
  // Same-millisecond rows: a `sending` claim always precedes its outcome.
  const last = [...rows].sort((a, b) => a.at - b.at || (a.outcome === "sending" ? -1 : 0) - (b.outcome === "sending" ? -1 : 0))[rows.length - 1]!;
  if (last.outcome === "sending" && now - last.at < LEASE_MS) return "wait";
  if (attempts >= MAX_ATTEMPTS) return "abandon";
  return now >= last.at + backoffMs(attempts) ? "send" : "wait";
}

function deliveryOf(row: Pick<ActivityLog, "details" | "createdAt">): (Attempt & { userId: string }) | null {
  const d = row.details as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || typeof d.userId !== "string" || typeof d.outcome !== "string") return null;
  return { userId: d.userId, outcome: d.outcome, at: row.createdAt.getTime() };
}

async function companyOf(db: Tx | typeof prisma, tenantId: string, runId: string) {
  const run = await db.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } }, select: { pipeline: { select: { companyId: true } } },
  });
  return run?.pipeline.companyId ?? null;
}

/**
 * Current recipients: tenant OWNER/ADMIN who are members of the alert's company
 * and have risk alerts on (no preference row = default on, as in push.ts).
 */
async function recipients(db: Tx | typeof prisma, tenantId: string, companyId: string): Promise<string[]> {
  const rows = await db.user.findMany({
    where: { tenantId, role: { in: ["OWNER", "ADMIN"] }, companyMemberships: { some: { tenantId, companyId } },
      OR: [{ notificationPref: null }, { notificationPref: { risks: true } }] },
    select: { id: true }, orderBy: { id: "asc" }, take: MAX_RECIPIENTS,
  });
  return rows.map(r => r.id);
}

async function eligible(db: Tx | typeof prisma, tenantId: string, alertId: string, runId: string, userId: string) {
  const alert = await db.activityLog.findFirst({
    where: { id: alertId, tenantId, resource: "run", resourceId: runId, action: { in: [...BUDGET_ALERT_ACTIONS] } },
    select: { id: true },
  });
  if (!alert) return false;
  const companyId = await companyOf(db, tenantId, runId);
  return !!companyId && (await recipients(db, tenantId, companyId)).includes(userId);
}

function record(db: Tx | typeof prisma, tenantId: string, alert: { id: string; runId: string }, userId: string,
    outcome: Outcome, attempt: number) {
  return db.activityLog.create({ data: {
    tenantId, actor: "system", action: DELIVERY_ACTION, resource: "activity", resourceId: alert.id,
    details: { userId, outcome, attempt, runId: alert.runId },
  } });
}

/**
 * Claim one attempt under SERIALIZABLE isolation: two drains that both read
 * "no attempt in flight" cannot both insert, one transaction aborts.
 * Returns the attempt number, or null when not due or lost the race.
 */
async function claim(tenantId: string, alert: { id: string; runId: string }, userId: string, now: number): Promise<number | "abandon" | null> {
  try {
    return await tenantTx(async tx => {
      const rows = (await tx.activityLog.findMany({
        where: { tenantId, action: DELIVERY_ACTION, resource: "activity", resourceId: alert.id },
        select: { details: true, createdAt: true },
      })).map(deliveryOf).filter((r): r is NonNullable<typeof r> => !!r && r.userId === userId);
      const step = nextStep(rows, now);
      if (step === "abandon") {
        await record(tx, tenantId, alert, userId, "abandoned", rows.filter(r => r.outcome === "sending").length);
        return "abandon" as const;
      }
      if (step !== "send") return null;
      const attempt = rows.filter(r => r.outcome === "sending").length + 1;
      await record(tx, tenantId, alert, userId, "sending", attempt);
      return attempt;
    }, { isolationLevel: "Serializable" });
  } catch (err) {
    // P2034 = serialization conflict: another drain owns it. Anything else is
    // logged (code only) and retried next pass.
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "P2034") logger.warn({ code: typeof code === "string" ? code : undefined }, "Budget alert claim failed");
    return null;
  }
}

let stopping = false;

/**
 * The first alert of its kind for this scope and month, or of this overrun
 * call. A threshold can be crossed again in the same month when open holds
 * settle below their worst case; only the first crossing is delivered.
 */
async function firstOfKind(tenantId: string, row: Pick<ActivityLog, "id" | "action" | "details">): Promise<boolean> {
  const d = row.details as Record<string, unknown> | null;
  const keys = row.action === "budget.overrun" ? ["callId"] : ["scopeId", "periodStart"];
  if (!d || typeof d !== "object" || keys.some(k => typeof d[k] !== "string")) return false;
  const first = await prisma.activityLog.findFirst({
    where: { tenantId, resource: "run", action: row.action,
      AND: keys.map(k => ({ details: { path: [k], equals: d[k] as string } })) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true },
  });
  return first?.id === row.id;
}

/**
 * One pass for one tenant, newest alerts first. At-least-once per recipient: a
 * crash after the push service accepted but before `accepted` is recorded can
 * repeat the push. `now` is the pass clock (tests move it forward; rows keep
 * their database time).
 */
export async function drainBudgetAlerts(tenantId: string, send: Sender = sendBudgetAlert, now = new Date()) {
  const since = new Date(now.getTime() - ALERT_WINDOW_MS);
  let cursor: { createdAt: Date; id: string } | null = null;
  const summary = { alerts: 0, duplicates: 0, accepted: 0, retry: 0, obsolete: 0, abandoned: 0 };
  for (let page = 0; page < MAX_PAGES && !stopping; page++) {
    const alerts: Array<Pick<ActivityLog, "id" | "resourceId" | "createdAt" | "action" | "details">> = await prisma.activityLog.findMany({
      where: { tenantId, resource: "run", action: { in: [...BUDGET_ALERT_ACTIONS] }, createdAt: { gte: since },
        ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}) },
      select: { id: true, resourceId: true, createdAt: true, action: true, details: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: PAGE,
    });
    if (!alerts.length) break;
    const last = alerts[alerts.length - 1]!;
    cursor = { createdAt: last.createdAt, id: last.id };
    const deliveries = await prisma.activityLog.findMany({
      where: { tenantId, action: DELIVERY_ACTION, resource: "activity", resourceId: { in: alerts.map(a => a.id) } },
      select: { resourceId: true, details: true, createdAt: true },
    });
    for (const row of alerts) {
      if (stopping) break;
      if (!row.resourceId) continue;
      const alert = { id: row.id, runId: row.resourceId };
      const level: AlertLevel = row.action.endsWith(".warn") ? "warn" : "limit";
      if (!await firstOfKind(tenantId, row)) { summary.duplicates++; continue; }
      const companyId = await companyOf(prisma, tenantId, alert.runId);
      if (!companyId) continue;
      summary.alerts++;
      for (const userId of await recipients(prisma, tenantId, companyId)) {
        const rows = deliveries.filter(d => d.resourceId === alert.id).map(deliveryOf)
          .filter((r): r is NonNullable<typeof r> => !!r && r.userId === userId);
        const step = nextStep(rows, now.getTime());
        if (step === "done" || step === "wait") continue;
        const attempt = await claim(tenantId, alert, userId, now.getTime());
        if (attempt === "abandon") { summary.abandoned++; continue; }
        if (attempt === null) continue;
        let outcome: Outcome = "retry";
        try {
          if (!await tenantTx(tx => eligible(tx, tenantId, alert.id, alert.runId, userId))) outcome = "obsolete";
          else if (await send(userId, alert.runId, tx => eligible(tx, tenantId, alert.id, alert.runId, userId), level)) outcome = "accepted";
        } catch {
          // Leave a retryable attempt. Never persist transport errors or tokens.
        }
        summary[outcome as Exclude<Outcome, "sending">]++;
        await tenantTx(tx => record(tx, tenantId, alert, userId, outcome, attempt));
      }
    }
    if (alerts.length < PAGE) break;
  }
  return summary;
}

let timer: NodeJS.Timeout | undefined;
let active: Promise<void> | undefined;

/** No-op unless BUDGET_ALERT_DELIVERY=true. */
export function initBudgetAlertDelivery() {
  if (timer || process.env.BUDGET_ALERT_DELIVERY !== "true") return;
  stopping = false;
  const tick = () => {
    if (active) return;
    active = runWithoutTenant("cron:budget-alerts", async () => {
      const tenants = await prisma.tenant.findMany({ select: { id: true } });
      for (const { id } of tenants) {
        if (stopping) break;
        await runWithTenant(id, () => drainBudgetAlerts(id)).catch(() => logger.warn("Budget alert delivery failed"));
      }
    }).catch(() => logger.warn("Budget alert sweep failed")).finally(() => { active = undefined; });
  };
  timer = setInterval(tick, 60_000);
  timer.unref();
  tick();
}

export async function stopBudgetAlertDelivery() {
  stopping = true;
  clearInterval(timer);
  timer = undefined;
  await active;
}
