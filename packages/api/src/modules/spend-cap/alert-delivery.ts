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
// role OWNER/ADMIN and company member) whose risk alerts are on. Each
// (alert, recipient) has ONE row in budget_alert_deliveries (schema batch
// #777; primary key tenant, alert, user): attempts, outcome and when it is due
// again. A failed or unconfirmed push never changes the alert or the spend
// state.
import type { ActivityLog, BudgetAlertDelivery, Prisma } from "@prisma/client";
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
/** Alerts older than this are not delivered any more (stale news). */
export const ALERT_WINDOW_MS = 7 * 24 * 3600_000;
export const MAX_ATTEMPTS = 5;
/** A `sending` row past its lease belongs to a crashed attempt. */
export const LEASE_MS = 60_000;
const PAGE = 100;
const MAX_PAGES = 10;
const MAX_RECIPIENTS = 200;

/** The ledger's outcomes (`no-device` is allowed by the table, unused here). */
export type Outcome = "sending" | "accepted" | "retry" | "obsolete" | "abandoned";
const FINAL: ReadonlySet<string> = new Set(["accepted", "obsolete", "abandoned"]);
/** One ledger row as the schedule sees it. `due` = epoch ms or null. */
export type Ledger = { attempts: number; outcome: string; due: number | null };

export function backoffMs(attempts: number): number {
  return Math.min(900, 30 * 2 ** attempts) * 1000;
}

/**
 * Pure: what to do next for one alert and one recipient, from its ledger row
 * (null = never attempted). `send` = claim a new attempt now. A `sending` row
 * is due when its lease ends, a `retry` row when its backoff ends.
 */
export function nextStep(row: Ledger | null, now: number): "send" | "wait" | "done" | "abandon" {
  if (!row) return "send";
  if (FINAL.has(row.outcome)) return "done";
  if (row.due !== null && now < row.due) return "wait";
  if (row.attempts >= MAX_ATTEMPTS) return "abandon";
  return "send";
}

function ledgerOf(row: Pick<BudgetAlertDelivery, "attempts" | "outcome" | "dueAt"> | null): Ledger | null {
  return row ? { attempts: Number(row.attempts), outcome: row.outcome, due: row.dueAt ? row.dueAt.getTime() : null } : null;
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

/**
 * The recheck right before the request, inside the push delivery transaction.
 * The recipient's user, membership and preference rows are held FOR SHARE until
 * the bounded request has ended: a demotion, a removal or an opt-out is either
 * seen here or waits for this one push. SKIP LOCKED: a row somebody is changing
 * right now means "not now" (retry with backoff), so this never waits while it
 * holds the push session, which rules out a deadlock with a sign-out. The run
 * is not locked: its heartbeat must not wait for a push. A person without a
 * preference row has nothing to hold: a first opt-out made meanwhile does not wait.
 */
async function lockedEligible(tx: Tx, tenantId: string, alertId: string, runId: string, userId: string) {
  const companyId = await companyOf(tx, tenantId, runId);
  if (!companyId) return false;
  const held = await tx.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM users u
    JOIN company_members m ON m.user_id = u.id AND m.tenant_id = u.tenant_id
    WHERE u.id = ${userId} AND u.tenant_id = ${tenantId} AND m.company_id = ${companyId}
    FOR SHARE OF u, m SKIP LOCKED`;
  if (held.length !== 1) return false;
  const pref = await tx.$queryRaw<{ id: string }[]>`
    SELECT n.id FROM notification_prefs n JOIN users u ON u.id = n.user_id
    WHERE n.user_id = ${userId} AND u.tenant_id = ${tenantId}
    FOR SHARE OF n SKIP LOCKED`;
  // No row at all = alerts on, nothing to hold; a row that was skipped is being changed.
  if (!pref.length && await tx.notificationPref.findFirst({ where: { userId, user: { tenantId } }, select: { id: true } })) return false;
  // Role, preference and alert are read again on the rows now held.
  return !stopping && await eligible(tx, tenantId, alertId, runId, userId);
}

const keyOf = (tenantId: string, alertId: string, userId: string) => ({ tenantId, alertId, userId });
/** The later of the pass clock and the wall clock. */
const clock = (now: number) => Math.max(now, Date.now());

/**
 * Claim one attempt: a compare-and-set on (attempts, outcome) of the ledger
 * row, or the first insert (primary key). Two drains that read the same row
 * cannot both win: the loser's conditional update matches nothing.
 * Returns the attempt number, "abandon" when it gave up, or null when not due
 * or another drain won.
 */
async function claim(tenantId: string, alertId: string, userId: string, now: number): Promise<number | "abandon" | null> {
  try {
    return await tenantTx(async tx => {
      const key = keyOf(tenantId, alertId, userId);
      const row = await tx.budgetAlertDelivery.findUnique({ where: { tenantId_alertId_userId: key } });
      const step = nextStep(ledgerOf(row), now);
      if (step === "done" || step === "wait") return null;
      // The lease runs from the claim, not from the start of the pass: a long
      // pass must not hand out leases that have already expired.
      const lease = new Date(clock(now) + LEASE_MS);
      if (!row) {
        const made = await tx.budgetAlertDelivery.createMany({
          data: [{ ...key, attempts: 1n, outcome: "sending", dueAt: lease }], skipDuplicates: true,
        });
        return made.count === 1 ? 1 : null;
      }
      const same = { ...key, attempts: row.attempts, outcome: row.outcome };
      if (step === "abandon") {
        const done = await tx.budgetAlertDelivery.updateMany({ where: same, data: { outcome: "abandoned", dueAt: null } });
        return done.count === 1 ? "abandon" as const : null;
      }
      const attempt = row.attempts + 1n;
      const won = await tx.budgetAlertDelivery.updateMany({ where: same, data: { attempts: attempt, outcome: "sending", dueAt: lease } });
      return won.count === 1 ? Number(attempt) : null;
    });
  } catch (err) {
    // Logged by code only and retried next pass.
    const code = (err as { code?: unknown } | null)?.code;
    logger.warn({ code: typeof code === "string" ? code : undefined }, "Budget alert claim failed");
    return null;
  }
}

/**
 * Record the outcome of the attempt this drain claimed. Only while the row is
 * still that attempt in `sending`: an attempt whose lease expired and was
 * claimed again by another drain does not overwrite the newer one.
 */
async function finish(tenantId: string, alertId: string, userId: string, attempt: number, outcome: Exclude<Outcome, "sending">, now: number) {
  await tenantTx(tx => tx.budgetAlertDelivery.updateMany({
    where: { ...keyOf(tenantId, alertId, userId), attempts: BigInt(attempt), outcome: "sending" },
    data: { outcome, dueAt: outcome === "retry" ? new Date(clock(now) + backoffMs(attempt)) : null },
  }));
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
 * repeat the push. `now` is the pass clock (tests move it forward); a lease or
 * backoff is measured from the later of it and the wall clock.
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
    const deliveries = await prisma.budgetAlertDelivery.findMany({
      where: { tenantId, alertId: { in: alerts.map(a => a.id) } },
      select: { alertId: true, userId: true, attempts: true, outcome: true, dueAt: true },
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
        const ledger = deliveries.find(d => d.alertId === alert.id && d.userId === userId) ?? null;
        const step = nextStep(ledgerOf(ledger), now.getTime());
        if (step === "done" || step === "wait") continue;
        const attempt = await claim(tenantId, alert.id, userId, now.getTime());
        if (attempt === "abandon") { summary.abandoned++; continue; }
        if (attempt === null) continue;
        let outcome: Exclude<Outcome, "sending"> = "retry";
        try {
          if (!await tenantTx(tx => eligible(tx, tenantId, alert.id, alert.runId, userId))) outcome = "obsolete";
          else if (await send(userId, alert.runId, tx => lockedEligible(tx, tenantId, alert.id, alert.runId, userId), level)) outcome = "accepted";
        } catch {
          // Leave a retryable attempt. Never persist transport errors or tokens.
        }
        summary[outcome]++;
        await finish(tenantId, alert.id, userId, attempt, outcome, now.getTime());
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
