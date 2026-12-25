/**
 * BRA-335 PR-1: the ONE write the failure and cut exits of a step use for the cost it already paid.
 * Only ever RAISES the cost on the row (written = max(existing, new)): the conditional update matches a row that has no cost or a lower
 * one, so a smaller figure, a retry or a stale read can never lower what is recorded. An amount that is not a finite number > 0 writes
 * nothing (never a 0 over an existing cost). The update is tenant-scoped (the row must belong to the acting tenant's pipeline).
 * Best effort: a database error is logged, never thrown (the step's own outcome is not changed by a failed accounting write).
 */
import { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { ownerWhere } from "../run/owner-context";
import type { ModelCosts } from "./model-cost";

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
 * GUV-03: the same for a manager run as a whole, whose figure is otherwise written only when the run ends or pauses: every limit reads it.
 * Raise-only, and only while this manager still holds its row and this worker its run. Best effort like the write above.
 */
export async function writeManagerRunCostFloor(
  o: { runId: string; tenantId: string; managerStepId: string; managerStartedAt: Date }, usd: number,
): Promise<void> {
  if (!Number.isFinite(usd) || usd <= 0) return;
  try {
    await prisma.run.updateMany({
      where: {
        id: o.runId, pipeline: { company: { tenantId: o.tenantId } }, ...ownerWhere(o.runId),
        steps: { some: { id: o.managerStepId, status: "RUNNING", startedAt: o.managerStartedAt } },
        OR: [{ costUsd: null }, { costUsd: { lt: usd } }],
      },
      data: { costUsd: usd },
    });
  } catch (err) {
    logger.warn({ runId: o.runId, usd, errName: err instanceof Error ? err.name : typeof err }, "manager run cost floor write failed (non-fatal)");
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
export function createStepCostTail(o: { runStepId: string; tenantId: string; floorUsd: () => number; claimStartedAt?: Date | null; modelCosts?: Pick<ModelCosts, "finish">; write?: (usd: number) => Promise<void> }): {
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
        if (o.write) await o.write(o.floorUsd());
        else await writeStepCostFloor(o.runStepId, o.tenantId, o.floorUsd(), o.claimStartedAt ? { startedAt: o.claimStartedAt } : undefined);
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
      await Promise.all([drain(), o.modelCosts?.finish()]);
    },
  };
}

/** BRA-555: at most this many rows are read for `counted`; PENDING / RUNNING rows come first. */
const SEED_ROW_CAP = 500;

/** An amount on a step row that can be added to a run total: a finite number in [0, 100000) (the column is Decimal(10,6); NaN and negatives are not amounts). */
const READABLE_COST = { gte: 0, lt: 100000 } as const;

/**
 * BRA-335 PR-3: what a new pass of a run starts its total from: the readable amounts of ALL step rows of the run (any status; old and new
 * rows of the same step index included), summed IN THE DATABASE (one aggregate; never one row fetched per step row). Tenant-scoped (the
 * rows must belong to the acting tenant's pipeline) and run-scoped. An unreadable amount (NaN, negative) adds nothing and is reported by
 * row id only (from the same bounded row query, at most 20 ids; amounts and error texts are never logged). No row: 0 (the first pass starts from 0 as before).
 *
 * `counted` = the amounts, per row id, of the rows another delivery can hand to this pass (PENDING = parked/cut, RUNNING = claimed by a
 * worker) AND of the rows that are COMPLETED (R3: a row that another worker finished between the runner's read of the completed rows and
 * this read is not restored, so the "finished by another worker" return must not add its amount a second time): the part of such a row that
 * the start counted. It is read BEFORE the sum, and rows only ever get raised, so a figure here is never above what the sum counted (a write
 * between the two reads makes the sum larger, never smaller: the safe side). A taken-over row is never COMPLETED at the start (a COMPLETED
 * row is terminal for a pass in flight; the PENDING -> RUNNING claim (executor.ts) never touches a COMPLETED row. A COMPLETED row is
 * reopened only through `run/router.ts`: the single-step rollback (COMPLETED -> ROLLED_BACK) followed by the rerun route, which accepts a
 * FAILED or ROLLED_BACK row and sets it back to RUNNING; that does not take anything out of a carried amount here because `counted` only
 * ever lowers what a step adds by what the start counted).
 * More than 500 such rows: PENDING / RUNNING rows are read first and are kept; only COMPLETED / unreadable rows (by id) are dropped and
 * are then not in `counted` (nothing is taken out: the over-counting side). The row reads and the sum come from ONE snapshot.
 *
 * KNOWN LIMIT (bilinen sınır; not a regression against the code before this change; closed in PR-4): the pass starts from
 * `max(recorded total, sum of the rows)` (`startOfPassUsd`). When the recorded total holds spend that no row shows (X: runs of earlier
 * versions, a lost claim on re-park, a failed park write) AND the rows hold spend that the recorded total never took in (L: the live amount
 * of a crashed worker's row, a single-step rerun), the start is lower than the real spend by min(X, L). Both exist at once only after a
 * crash (at most one turn) or a rerun on a run of that kind. Measured: real 1.2, start 1.0 (the code before this change: 0.1).
 */
export async function readRunCostSeed(runId: string, tenantId: string): Promise<{ totalUsd: number; counted: Map<string, number> }> {
  const scope = { runId, run: { pipeline: { company: { tenantId } } } };
  // BRA-555: the row reads and the aggregate share ONE snapshot (REPEATABLE READ). A worker that still writes a row of this run while a
  // takeover pass starts is then either in both reads or in neither, never in the sum but not in `counted` (that counts it twice).
  // The tenant binding of `tenantTx` is kept (same RLS scope as before).
  const { rows, agg } = await tenantTx(async (tx) => {
    // PENDING / RUNNING rows come FIRST and are never pushed out by finished rows: the cap only ever drops COMPLETED / unreadable rows,
    // ordered by id, so which rows are dropped is deterministic.
    const active = await tx.runStep.findMany({
      where: { ...scope, status: { in: ["PENDING", "RUNNING"] } },
      select: { id: true, status: true, costUsd: true },
      orderBy: { id: "asc" },
      take: SEED_ROW_CAP,
    });
    const room = SEED_ROW_CAP - active.length;
    const rest = room > 0
      ? await tx.runStep.findMany({
          where: { ...scope, status: { notIn: ["PENDING", "RUNNING"] }, OR: [{ status: "COMPLETED" }, { costUsd: { not: null }, NOT: { costUsd: READABLE_COST } }] },
          select: { id: true, status: true, costUsd: true },
          orderBy: { id: "asc" },
          take: room,
        })
      : [];
    const sum = await tx.runStep.aggregate({ where: { ...scope, costUsd: READABLE_COST }, _sum: { costUsd: true } });
    return { rows: [...active, ...rest], agg: sum };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  const counted = new Map<string, number>();
  const unreadable: string[] = [];
  for (const r of rows) {
    const n = Number(r.costUsd ?? 0);
    const readable = r.costUsd === null || (Number.isFinite(n) && n >= 0 && n < 100000);
    if (!readable) { if (unreadable.length < 20) unreadable.push(r.id); continue; }
    if ((r.status === "PENDING" || r.status === "RUNNING" || r.status === "COMPLETED") && r.costUsd !== null) counted.set(r.id, n);
  }
  const total = Number(agg._sum.costUsd ?? 0);
  const totalUsd = Number.isFinite(total) && total > 0 ? total : 0;
  if (unreadable.length > 0) logger.warn({ runId, runStepIds: unreadable }, "run total start: step rows with an unreadable cost were not counted");
  return { totalUsd, counted };
}

/**
 * BRA-335 PR-3 (R4): the ONE figure a pass starts its run total from, used by the runner and by the retry gate (`run/router.ts`) so that both
 * see the same number: `max(recorded total, sum of the rows)`. An unreadable recorded total (null, NaN, negative, not a number) counts as 0.
 * See the KNOWN LIMIT on `readRunCostSeed`.
 */
export function startOfPassUsd(recordedUsd: unknown, rowsUsd: number): number {
  const recorded = Number(recordedUsd ?? 0);
  const rows = Number.isFinite(rowsUsd) && rowsUsd > 0 ? rowsUsd : 0;
  return Math.max(Number.isFinite(recorded) && recorded > 0 ? recorded : 0, rows);
}

/**
 * BRA-335 PR-3: what a step result adds to the run total once the part of its row that the start already counted is taken out:
 * `leg − min(portion, counted, leg)`, never negative (R5: a negative or NaN leg adds 0). `portion` is how much of the leg's cost is the row's earlier amount (a taken-over row's
 * carried amount, the finished amount of a row another worker completed; 0 for every other result); `counted` is what the start counted for
 * that row (0 when the row did not exist then). An unreadable `counted` or `portion` (NaN, negative, not a number) takes nothing out (the
 * over-counting, safe side) and `onUnreadable` is told (the caller logs the row id only).
 */
export function netOfCounted(legCostUsd: number, portionUsd: unknown, countedUsd: unknown, onUnreadable?: () => void): number {
  const leg = Number.isFinite(legCostUsd) && legCostUsd > 0 ? legCostUsd : 0;
  if (portionUsd === undefined || portionUsd === null || portionUsd === 0) return leg;
  const portion = Number(portionUsd);
  const counted = countedUsd === undefined || countedUsd === null ? 0 : Number(countedUsd);
  if (!Number.isFinite(portion) || portion < 0 || !Number.isFinite(counted) || counted < 0) {
    onUnreadable?.();
    return leg;
  }
  return Math.max(0, leg - Math.min(portion, counted, leg));
}
