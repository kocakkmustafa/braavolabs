/**
 * EK4-06 · Measured use of our own servers per tenant and UTC day (`hosted_usage`). Measurement only: nothing here limits,
 * refuses or bills, and a failed write never fails the work it measures. Off unless HOSTED_USAGE_METER=true.
 *
 *  - notification_attempts: one per destination handed to the push service, delivered or not (services/push.ts).
 *  - stored_bytes: a sample once a day of the generated media of the tenant (`media_assets`), the only files the database
 *    holds. Never summed over days.
 *  - cpu_micros: CPU time of the worker process while runs are worked on. One process works on several runs at a time and
 *    Node cannot say which of them used the CPU, so the time is shared out evenly between the runs that were active. It is
 *    booked when a run job ends (on that day); a killed process loses what was not booked. API requests are not counted.
 *
 * No row = not measured, never zero.
 */
import { prisma, tenantTx } from "./db";
import { logger } from "./logger";
import { runWithTenant } from "./tenant-context";

export const hostedUsageEnabled = () => process.env.HOSTED_USAGE_METER === "true";

type Counter = "cpu_micros" | "notification_attempts";
const MAX = BigInt(Number.MAX_SAFE_INTEGER); // the CHECK of the table

async function add(tenantId: string, metric: Counter, amount: number): Promise<void> {
  if (!Number.isSafeInteger(amount) || amount <= 0) return;
  await runWithTenant(tenantId, () => tenantTx(tx => tx.$executeRaw`
    INSERT INTO hosted_usage (tenant_id, metric, day, value)
    VALUES (${tenantId}, ${metric}, (clock_timestamp() AT TIME ZONE 'UTC')::date, ${BigInt(amount)})
    ON CONFLICT (tenant_id, metric, day) DO UPDATE
      SET value = LEAST(hosted_usage.value + excluded.value, ${MAX}), measured_at = clock_timestamp()`));
}

/** One entry per destination that was handed to the push service. */
export async function countNotificationAttempts(userIds: readonly string[]): Promise<void> {
  if (!hostedUsageEnabled() || !userIds.length) return;
  try {
    const users = await prisma.user.findMany({ where: { id: { in: [...new Set(userIds)] } }, select: { id: true, tenantId: true } });
    const tenantOf = new Map(users.map(u => [u.id, u.tenantId]));
    const counts = new Map<string, number>();
    for (const id of userIds) {
      const tenantId = tenantOf.get(id);
      if (tenantId) counts.set(tenantId, (counts.get(tenantId) ?? 0) + 1);
    }
    for (const [tenantId, count] of counts) await add(tenantId, "notification_attempts", count);
  } catch (err) {
    logger.warn({ err }, "Hosted usage: notification attempts not counted");
  }
}

const active = new Set<{ micros: number }>();
let last: NodeJS.CpuUsage | undefined;
/** Shares out the CPU time since the previous call between the runs active in that time. */
function settle(): void {
  const used = last && process.cpuUsage(last);
  last = process.cpuUsage();
  if (!used || !active.size) return;
  const share = Math.floor((used.user + used.system) / active.size);
  for (const run of active) run.micros += share;
}

/** Runs one job of the run worker and books its share of the CPU time. The result and the error of the job pass through. */
export async function measureRunCpu<T>(tenantId: string | undefined, work: () => Promise<T>): Promise<T> {
  if (!hostedUsageEnabled() || !tenantId) return work();
  const mine = { micros: 0 };
  settle();
  active.add(mine);
  try {
    return await work();
  } finally {
    settle();
    active.delete(mine);
    await add(tenantId, "cpu_micros", mine.micros).catch(err => logger.warn({ err }, "Hosted usage: CPU time not booked"));
  }
}

let sampledDay = "";
/** Samples the stored bytes of every tenant once per UTC day; the hourly sweep calls it, so a missed hour is made up. */
export async function sampleStoredBytes(now = new Date()): Promise<void> {
  if (!hostedUsageEnabled()) return;
  const day = now.toISOString().slice(0, 10);
  if (sampledDay === day) return;
  let failed = 0;
  for (let after = ""; ;) {
    const page = await prisma.tenant.findMany({ where: { id: { gt: after } }, orderBy: { id: "asc" }, take: 500, select: { id: true } });
    for (const { id } of page) {
      try {
        // A second worker or a restart on the same day keeps the first sample.
        await runWithTenant(id, () => tenantTx(tx => tx.$executeRaw`
          INSERT INTO hosted_usage (tenant_id, metric, day, value)
          SELECT ${id}, 'stored_bytes', ${day}::date, LEAST(COALESCE(SUM(size_bytes::bigint), 0), ${MAX})
          FROM media_assets WHERE tenant_id = ${id}
          HAVING NOT EXISTS (SELECT 1 FROM hosted_usage WHERE tenant_id = ${id} AND metric = 'stored_bytes' AND day = ${day}::date)
          ON CONFLICT (tenant_id, metric, day) DO NOTHING`));
      } catch (err) {
        failed += 1;
        logger.warn({ err, tenantId: id }, "Hosted usage: stored bytes not sampled");
      }
    }
    if (page.length < 500) break;
    after = page[page.length - 1].id;
  }
  if (!failed) sampledDay = day;
}
