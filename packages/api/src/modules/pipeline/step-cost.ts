/**
 * BRA-335 PR-1: the ONE write the failure and cut exits of a step use for the cost it already paid.
 * Only ever RAISES the cost on the row (written = max(existing, new)): the conditional update matches a row that has no cost or a lower
 * one, so a smaller figure, a retry or a stale read can never lower what is recorded. An amount that is not a finite number > 0 writes
 * nothing (never a 0 over an existing cost). The update is tenant-scoped (the row must belong to the acting tenant's pipeline).
 * Best effort: a database error is logged, never thrown (the step's own outcome is not changed by a failed accounting write).
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";

export async function writeStepCostFloor(runStepId: string, tenantId: string, usd: number, claim?: { startedAt: Date }): Promise<void> {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return;
  try {
    await prisma.runStep.updateMany({
      where: {
        id: runStepId,
        // BRA-335 PR-2: a live write (a step still running) goes only while the row is still THIS worker's claim: RUNNING with the
        // startedAt this call holds. A row another worker took over, parked or finished is never written by a late figure of this one.
        ...(claim ? { status: "RUNNING" as const, startedAt: claim.startedAt } : {}),
        run: { pipeline: { company: { tenantId } } },
        OR: [{ costUsd: null }, { costUsd: { lt: usd } }],
      },
      data: { costUsd: usd },
    });
  } catch (err) {
    // BRA-335 PR-2: id and amount only; the error's text (it can carry query values) is never logged
    // r2 V4: plus the error CODE when it is a short fixed code (e.g. Prisma P2024); never the message
    const code = (err as { code?: unknown } | null)?.code;
    logger.warn({ runStepId, usd, errName: err instanceof Error ? err.name : typeof err, ...(typeof code === "string" && /^[A-Za-z0-9_]{1,24}$/.test(code) ? { errCode: code } : {}) }, "step cost floor write failed (non-fatal)");
  }
}

/**
 * BRA-335 PR-2: how long a step's exit waits for its pending cost write before it goes on (the step's result never changes; a database
 * that does not answer must not hold a step forever). A mutable object only so a test can shorten it.
 */
export const STEP_COST_DRAIN = { maxMs: 3000 };

/**
 * BRA-335 PR-2: the live cost of ONE running step. `schedule()` is called after every paid turn; it never waits: the writes of a step run
 * one at a time (a write in flight + at most one more pending, and the pending one reads the figure when it starts, so it carries every
 * turn paid meanwhile). A write failure is swallowed by `writeStepCostFloor` (the next write carries the whole floor, it is cumulative).
 * `finish()` is called on EVERY exit of the step before the exit's own last write: it stops new writes and waits (bounded by
 * STEP_COST_DRAIN) for the one in flight, so no write of this step starts after the step ended.
 * Crash window: between the provider's answer and the arrival of the write at most ONE paid turn can be missing from the row.
 */
export function createStepCostTail(o: { runStepId: string; tenantId: string; floorUsd: () => number; claimStartedAt?: Date | null }): {
  schedule: () => void;
  drain: () => Promise<void>;
  finish: () => Promise<void>;
} {
  let pump: Promise<void> | null = null;
  let dirty = false;
  let closed = false;
  const run = async () => {
    while (dirty) {
      dirty = false;
      try {
        await writeStepCostFloor(o.runStepId, o.tenantId, o.floorUsd(), o.claimStartedAt ? { startedAt: o.claimStartedAt } : undefined);
      } catch {
        /* writeStepCostFloor never throws; a throwing floorUsd must not stop the step either */
      }
    }
  };
  const drain = async () => {
    const p = pump;
    if (!p) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      p.then(() => false),
      new Promise<boolean>((res) => { timer = setTimeout(() => res(true), STEP_COST_DRAIN.maxMs); timer.unref?.(); }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) logger.warn({ runStepId: o.runStepId, maxMs: STEP_COST_DRAIN.maxMs }, "step cost write did not finish in time at the step's exit (not waited for; the step's result is unchanged)");
  };
  return {
    schedule: () => {
      // r2 V3: ownership unknown (`null`): no live write at all (`undefined` = not given: only the unit tests of the tail itself)
      if (closed || o.claimStartedAt === null) return;
      dirty = true;
      if (!pump) pump = run().finally(() => { pump = null; });
    },
    drain,
    finish: async () => {
      closed = true;
      await drain();
    },
  };
}
