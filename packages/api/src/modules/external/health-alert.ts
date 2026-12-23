/**
 * MOB-14: tells the people who can see a connected automation that it turned LATE or that it never succeeded.
 *
 * The verdict is the one of health.ts (a poll is no success). One silence is one alert: its key is the last success
 * the verdict rests on, and the activity row with that key is written before anything is sent, so two servers or a
 * restart cannot say it twice. A push that is lost is not repeated; the list on the phone shows the state anyway.
 * A flow that was paused from here on purpose, and a company in the archive, are silent for a reason.
 *
 * Nothing here calls the provider or changes the connection. Behind EXTERNAL_AUTOMATION_ALERTS and
 * EXTERNAL_AUTOMATION_HEALTH, both OFF by default: alerts go on after the phones have the list.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { closureOfWork } from "../../lib/account-closure";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { connectionHealth, healthEnabled, type ConnectionHealth } from "./health";

export const HEALTH_ALERT_ACTION = "external.health.alert";
export const alertsEnabled = () => process.env.EXTERNAL_AUTOMATION_ALERTS === "true" && healthEnabled();
const SWEEP_MS = 5 * 60_000;
const PAGE = 100;

const SELECT = {
  id: true, tenantId: true, companyId: true, platform: true, enabled: true, status: true, pollIntervalSec: true,
  lastPolledAt: true, lastError: true, lateAfterSec: true, createdAt: true,
} satisfies Prisma.ExternalConnectionSelect;
type Row = Prisma.ExternalConnectionGetPayload<{ select: typeof SELECT }>;

/** Is this silence worth an alert now? A connection that is new, or was not looked at for as long as the threshold, is not. */
export function alertDue(conn: Pick<Row, "createdAt" | "lastPolledAt" | "pollIntervalSec">, health: ConnectionHealth, now: Date): boolean {
  if (health.verdict === "OK") return false;
  const limit = health.threshold.seconds * 1000;
  // Switched off for a while and on again: what happened meanwhile is only known after the next poll.
  const seen = Math.min(limit, 2 * conn.pollIntervalSec * 1000 + SWEEP_MS);
  if (!conn.lastPolledAt || +now - +conn.lastPolledAt > seen) return false;
  return health.verdict === "LATE" || +now - +conn.createdAt > limit;
}

const incident = (conn: Row, health: ConnectionHealth) => "eha_" + createHash("sha256")
  .update(JSON.stringify([conn.tenantId, conn.id, health.lastSuccess?.at ?? null])).digest("hex").slice(0, 40);

/**
 * Is a pause from here the reason for the silence? One n8n connection holds many flows: a pause explains the silence only
 * when the newest successes all belong to flows that are paused now. A run that was under way at the pause and ended after
 * it is no sign of a resume.
 */
async function pausedOnPurpose(conn: Row, health: ConnectionHealth): Promise<boolean> {
  const { tenantId } = conn;
  const controls = await prisma.activityLog.findMany({
    where: { tenantId, resourceId: conn.id, action: { in: ["external.control.pause", "external.control.resume"] }, details: { path: ["ok"], equals: true } },
    orderBy: { createdAt: "desc" }, take: 500, select: { action: true, createdAt: true, details: true },
  });
  const field = (json: unknown, name: string) => conn.platform === "N8N" ? (json as Record<string, unknown> | null)?.[name] : undefined;
  // The last word on each flow: when it was paused, or null when it was resumed.
  const flows = new Map<unknown, Date | null>();
  for (const c of controls) {
    const flow = field(c.details, "targetId");
    if (!flows.has(flow)) flows.set(flow, c.action === "external.control.pause" ? c.createdAt : null);
  }
  const pauses = [...flows.values()].filter((at) => at !== null);
  if (!pauses.length) return false;
  if (!health.lastSuccess) return true;
  const runs = await prisma.externalRun.findMany({
    where: { connectionId: conn.id, connection: { tenantId }, status: "COMPLETED" },
    orderBy: [{ startedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }], take: 50,
    select: { startedAt: true, finishedAt: true, raw: true },
  });
  // Rows from before the flow was kept say nothing about it: they count only when no row names one.
  const named = runs.filter((r) => field(r.raw, "workflowId") !== undefined);
  return (named.length ? named : runs).every((r) => {
    const at = named.length ? flows.get(field(r.raw, "workflowId")) : pauses[0];
    const began = r.startedAt ?? r.finishedAt;
    return !!at && !!began && +began <= +at;
  });
}

/** True when this call was the one that said it. */
export async function alertConnection(conn: Row, now = new Date(), send: typeof notifyUser = notifyUser): Promise<boolean> {
  const { tenantId } = conn;
  const health = await connectionHealth(conn, now);
  if (!alertDue(conn, health, now)) return false;
  // Switched off, moved to another company or deleted since the page was read: nothing is said.
  const still = await prisma.externalConnection.findFirst({
    where: { id: conn.id, tenantId, companyId: conn.companyId, enabled: true }, select: { id: true },
  });
  if (!still) return false;
  if (conn.companyId && await prisma.company.findFirst({
    where: { id: conn.companyId, tenantId, status: "ARCHIVED" }, select: { id: true },
  })) return false;
  if (await pausedOnPurpose(conn, health)) return false;
  const { count } = await prisma.activityLog.createMany({ skipDuplicates: true, data: [{
    id: incident(conn, health), tenantId, actor: "system", action: HEALTH_ALERT_ACTION,
    resource: "external_connection", resourceId: conn.id,
    details: { verdict: health.verdict, lastSuccessAt: health.lastSuccess?.at ?? null, thresholdSec: health.threshold.seconds },
  }] });
  if (count !== 1) return false;
  // The same people who may open the connection: everyone of the workspace, or the members of its company.
  const people = await prisma.user.findMany({
    where: { tenantId, ...(conn.companyId ? { companyMemberships: { some: { tenantId, companyId: conn.companyId } } } : {}) },
    select: { id: true },
  });
  // Together: the time in which a stopping server could leave someone out stays short.
  await Promise.allSettled(people.map(({ id }) => send(id, "risk", {
    title: "An automation may have stopped",
    body: "No success was seen in the expected time.",
    localized: { title: "push.automationSilentTitle", body: "push.automationSilentBody" },
    data: { kind: "risk", stopType: "automation_silent" },
  })));
  return true;
}

let stopping = false;
export async function sweepHealthAlerts(send: typeof notifyUser = notifyUser): Promise<void> {
  await runWithoutTenant("cron:external-health-alerts", async () => {
    let after = "";
    while (!stopping) {
      const rows = await prisma.externalConnection.findMany({
        where: { enabled: true, id: { gt: after } }, orderBy: { id: "asc" }, take: PAGE, select: SELECT,
      });
      if (!rows.length) return;
      after = rows[rows.length - 1]!.id;
      for (const conn of rows) {
        if (stopping) return;
        await runWithTenant(conn.tenantId, async () => {
          if (!await closureOfWork(conn.tenantId)) await alertConnection(conn, new Date(), send);
        }).catch((err) => logger.warn({ connectionId: conn.id, err }, "Automation health alert failed (isolated)"));
      }
    }
  });
}

let timer: NodeJS.Timeout | undefined;
let active: Promise<void> | undefined;
export function initHealthAlerts(): void {
  if (timer || !alertsEnabled()) return;
  stopping = false;
  timer = setInterval(() => {
    active ??= sweepHealthAlerts()
      .catch((err) => logger.warn({ err }, "Automation health alert sweep failed"))
      .finally(() => { active = undefined; });
  }, SWEEP_MS);
  timer.unref();
}

export async function stopHealthAlerts(): Promise<void> {
  stopping = true;
  clearInterval(timer);
  timer = undefined;
  await active;
}
