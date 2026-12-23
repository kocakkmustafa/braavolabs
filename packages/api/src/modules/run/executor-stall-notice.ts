import type { Redis } from "ioredis";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { grantClock } from "../approval/grant-clock";
import { bounded } from "../device/bounded";
import { isProposal, markerOf } from "./proposal-run";
import { readStalls, stallEventsEnabled, turnOverdueMs, type StallEvent } from "./executor-stall";

// BRA-456 BIL-01: a stuck computer step reaches its owner's phone once, and a lease that lapsed
// long ago ends, so that the owner can give its unknown effect up. OFF with COMPUTER_STALL_EVENTS.
// Contract: docs/computer-stall-events.md, "Phone notice" and "Lapsed leases".
export const STALL_SWEEP_MS = 30_000;
// Older stalls are never announced: not after a restart, not when the switch is turned on.
export const STALL_NOTICE_WINDOW_MS = 60 * 60_000;
// Longer than the window, so one stall can never be announced a second time.
const TOLD_TTL_S = 3 * 60 * 60;

type Store = Pick<Redis, "set">;
type Send = typeof notifyUser;

/**
 * Ends assignments whose lease lapsed at least the worker's whole settlement wait ago while their
 * effect is still unknown: the worker has given up and the computer cannot renew a lapsed lease.
 * Nothing is settled or retried. A late settlement still lands on the effect; the stall changes
 * from `computer_silent` to `return_unsettled`, which its owner may abandon.
 */
export async function endLapsedLeases(tenantId: string, now: Date): Promise<number> {
  const lapsed = { tenantId, ended: false, expiresAt: { lte: new Date(now.getTime() - turnOverdueMs()) }, effect: { is: { settledAt: null } } };
  return tenantTx(async tx => {
    const rows = await tx.executionAssignment.findMany({ where: lapsed, select: { id: true }, orderBy: { expiresAt: "asc" }, take: 200 });
    let ended = 0;
    for (const { id } of rows) {
      const done = await tx.executionAssignment.updateMany({ where: { ...lapsed, id }, data: { ended: true } });
      if (!done.count) continue;
      ended += 1;
      await tx.activityLog.create({ data: { tenantId, actor: "system", action: "executor.lease_ended", resource: "execution_assignment", resourceId: id } });
    }
    return ended;
  });
}

/** Everyone in this tenant with a computer step that may have become stuck within the window. */
async function ownersWithStalls(tenantId: string, now: Date): Promise<string[]> {
  const from = new Date(now.getTime() - STALL_NOTICE_WINDOW_MS);
  const [effects, silent] = [
    await prisma.executionEffect.findMany({
      // An overdue turn is stuck only from the end of the settlement wait on.
      where: { tenantId, settledAt: null, dispatchedAt: { gte: new Date(from.getTime() - turnOverdueMs()) }, assignment: { tenantId } },
      select: { assignment: { select: { userId: true } } },
    }),
    await prisma.executionAssignment.findMany({
      where: { tenantId, ended: false, expiresAt: { gte: from, lte: now } }, distinct: ["userId"], select: { userId: true },
    }),
  ];
  return [...new Set([...effects.map(e => e.assignment.userId), ...silent.map(a => a.userId)])];
}

/** The run its owner can open: for an action an agent asked for, the run that asked. null: not theirs. */
async function runToOpen(tenantId: string, userId: string, runId: string): Promise<string | null> {
  const run = await prisma.run.findFirst({ where: { id: runId, tenantId, ownerUserId: userId }, select: { id: true, input: true } });
  if (!run) return null;
  return isProposal(run.id) ? markerOf(run.input)?.parentRunId ?? null : run.id;
}

// One step can change its kind (silent, then handed back). The person hears of it once, and a
// second time only when something was handed out in between, because then the result is unknown.
const told = (s: StallEvent) => `computer-stall:told:${s.assignmentId}:${s.effectId ? "unknown" : "waiting"}`;

/**
 * One round for one tenant. `before` holds the stall ids of the last round: only what is still
 * stuck a round later is announced, so a settlement that is just on its way raises nothing.
 * Returns the ids of this round. At most once: the marker is written before the push.
 */
export async function announceStalls(tenantId: string, now: Date, before: ReadonlySet<string>, store: Store, send: Send = notifyUser): Promise<string[]> {
  const seen: string[] = [];
  const from = now.getTime() - STALL_NOTICE_WINDOW_MS;
  for (const userId of await ownersWithStalls(tenantId, now)) {
    const answer = await readStalls({ tenantId, userId });
    for (const stall of answer?.stalls ?? []) {
      seen.push(stall.id);
      if (!before.has(stall.id) || Date.parse(stall.since) < from) continue;
      const id = await runToOpen(tenantId, userId, stall.runId);
      if (!id) continue;
      // Without an answer from the store nobody knows whether it was announced: the next round asks again.
      const first = await bounded(store.set(told(stall), "1", "EX", TOLD_TTL_S, "NX"), null);
      if (first !== "OK") continue;
      // The preference for things that need attention, on unless the person turned it off.
      await send(userId, "risk", {
        title: "A computer step is stuck",
        body: stall.effectId ? "It is not known whether the last action was done. Look at the computer first."
          : "The computer stopped answering before anything was done.",
        localized: { title: "push.stallTitle", body: stall.effectId ? "push.stallUnknown" : "push.stallWaiting" },
        data: { kind: "run", id },
      });
    }
  }
  return seen;
}

/** Every tenant with a run that is running or changed within the window. The tables of the executor are bound to one tenant each. */
async function tenantsAtWork(now: Date): Promise<string[]> {
  const rows = await prisma.run.findMany({
    where: { tenantId: { not: null }, ownerUserId: { not: null },
      OR: [{ status: "RUNNING" }, { updatedAt: { gte: new Date(now.getTime() - STALL_NOTICE_WINDOW_MS - turnOverdueMs()) } }] },
    distinct: ["tenantId"], select: { tenantId: true },
  });
  return rows.flatMap(r => r.tenantId ?? []);
}

let last: ReadonlySet<string> = new Set();
/** Exported for tests; the timer below drives it. */
export async function sweepStalls(store: Store, send: Send = notifyUser, go: () => boolean = () => true): Promise<void> {
  if (!stallEventsEnabled()) return;
  return runWithoutTenant("cron:computer-stalls", async () => {
    const now = await grantClock();
    const seen: string[] = [];
    for (const tenantId of await tenantsAtWork(now)) {
      if (!go()) return;
      await runWithTenant(tenantId, async () => {
        await endLapsedLeases(tenantId, now).catch(err => logger.warn({ err, tenantId }, "Ending lapsed computer leases failed"));
        seen.push(...await announceStalls(tenantId, now, last, store, send));
      }).catch(err => logger.warn({ err, tenantId }, "Computer stall notice failed"));
    }
    last = new Set(seen);
  });
}

let timer: NodeJS.Timeout | undefined;
let active: Promise<void> | undefined;
let stopping = false;
export function initStallNotices(store: Store) {
  if (timer || !stallEventsEnabled()) return;
  stopping = false;
  timer = setInterval(() => {
    active ??= sweepStalls(store, notifyUser, () => !stopping)
      .catch(err => logger.warn({ err }, "Computer stall sweep failed")).finally(() => { active = undefined; });
  }, STALL_SWEEP_MS);
  timer.unref();
}

export async function stopStallNotices() {
  stopping = true;
  clearInterval(timer);
  timer = undefined;
  await active;
}
