import { createHash } from "node:crypto";
import { grantClockIn } from "../approval/grant-clock";
import { scoped } from "./execution-assignment";
import { fresh, powerSchema, statement, verifyStatement, type Actor } from "./executor-contract";
import { executorContractEnabled, guarded, lockedKey } from "./executor-dispatch";

// MOB-05: the computer that holds a step says that it goes to sleep, or that it is awake again, signed by its executor
// key. A fact for the owner's screens, never permission. Contract: executor-contract.md, "Sleep and wake".
export const powerEventsEnabled = () => executorContractEnabled() && process.env.COMPUTER_SLEEP_EVENTS === "true";

const RESOURCE = "execution_assignment";
const SLEEP = "executor.sleep", WAKE = "executor.wake";
// A computer that naps more often than this within one step attempt is no longer listened to.
const MAX_EVENTS = 40;

export async function reportPower(actor: Actor, body: unknown, now = Date.now()): Promise<boolean> {
  if (!powerEventsEnabled()) return false;
  const parsed = powerSchema.safeParse(body);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return false;
  const b = parsed.data;
  const { tenantId, userId } = actor;
  return await guarded(tenantId, async tx => {
    const key = await lockedKey(tx, actor, b.computerId, b.keyId);
    if (!key || !await verifyStatement(key, b.signature, statement.power(actor, b))) return null;
    const a = await tx.executionAssignment.findFirst({
      where: { id: b.assignmentId, tenantId, userId, computerId: b.computerId, connectionId: b.connectionId },
      select: { id: true, ended: true, sequence: true, expiresAt: true, effect: { select: { id: true } } },
    });
    if (!a) return null;
    const id = "epw_" + createHash("sha256").update(JSON.stringify([tenantId, a.id, b.event, b.issuedAtMs])).digest("hex").slice(0, 40);
    const said = await tx.activityLog.findMany({ where: { tenantId, resource: RESOURCE, resourceId: a.id, action: { in: [SLEEP, WAKE] } },
      select: { id: true, action: true }, take: MAX_EVENTS });
    if (said.some(e => e.id === id)) return true;
    if (said.length >= MAX_EVENTS) return null;
    if (b.event === "sleep") {
      const at = await grantClockIn(tx);
      if (a.ended || a.sequence < 1n || a.expiresAt <= at) return null;
      // Nothing was dispatched: nothing will be. The lease is over now, not only when it runs out.
      if (!a.effect && (await tx.executionAssignment.updateMany({ where: { id: a.id, tenantId, ended: false, expiresAt: { gt: at } },
        data: { expiresAt: at } })).count !== 1) return null;
    } else if (!said.some(e => e.action === SLEEP)) return null;
    await tx.activityLog.create({ select: { id: true }, data: { id, tenantId, actor: userId, action: b.event === "sleep" ? SLEEP : WAKE,
      resource: RESOURCE, resourceId: a.id, details: { v: b.v, issuedAtMs: b.issuedAtMs } } });
    return true;
  }) === true;
}

type Snapshot = { id: string; status: string; ownerUserId?: string | null; steps: { id: string; status: string; startedAt: Date | null }[] };

/** For the run detail: the computer of the running step said that it sleeps and has not been heard of since. */
export async function asleepComputer(actor: Actor, run: Snapshot) {
  if (!powerEventsEnabled() || run.status !== "RUNNING") return null;
  const active = run.steps.filter(s => s.status === "RUNNING");
  const step = active[0];
  if (active.length !== 1 || !step?.startedAt) return null;
  const { tenantId, userId } = actor;
  const attempt = step.startedAt;
  try {
    return await scoped(tenantId, async tx => {
      const a = await tx.executionAssignment.findFirst({
        where: { tenantId, userId, runId: run.id, stepId: step.id, attempt }, select: { id: true, computerId: true },
      });
      // A revoked computer is not asleep: its wake could never be heard.
      if (!a || !await tx.executorCredential.findFirst({ where: { computerId: a.computerId, tenantId, userId, revokedAt: null },
        select: { computerId: true } })) return null;
      const said = await tx.activityLog.findMany({ where: { tenantId, resource: RESOURCE, resourceId: a.id, action: { in: [SLEEP, WAKE] } },
        select: { action: true, createdAt: true, details: true }, take: MAX_EVENTS });
      // The computer's own order: a sleep that arrives after its wake is old news.
      const order = (e: (typeof said)[number]) => Number((e.details as { issuedAtMs?: unknown } | null)?.issuedAtMs) || 0;
      const last = said.sort((x, y) => order(y) - order(x))[0];
      if (last?.action !== SLEEP) return null;
      // Its wake was lost, but a lease it got since then (a lease is 15 seconds) says that it is awake.
      if (await tx.executionAssignment.findFirst({ where: { tenantId, userId, computerId: a.computerId, id: { not: a.id },
        sequence: { gt: 0 }, expiresAt: { gt: new Date(last.createdAt.getTime() + 15_000) } }, select: { id: true } })) return null;
      return { executionHost: "unknown" as const, computerAsleep: { runId: run.id, stepId: step.id, startedAt: attempt.toISOString(),
        computer: a.computerId.slice(-12), since: last.createdAt.toISOString() } };
    });
  } catch { return null; }
}
