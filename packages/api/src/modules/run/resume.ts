/**
 * Shared "resume a run" writers (BRA-P0-02c-2 moved here from run/router.ts in
 * 02c-3 so the approval `decide` route uses the exact same pattern, not a copy).
 */
import { AppError } from "../../middleware/error";
import { transitionRun, isJobStateDualWriteEnabled, type RunTransitionClient, type TransitionOptions, type TransitionOutcome } from "./transition";
import type { JobState } from "./job-state";
import { approvalsWait } from "../approval/wait-switch";

/** 409 for a decision that was not saved because the run was moving: the same decision can be sent again. */
export const RUN_NOT_READY = "RUN_NOT_READY";

/**
 * Turn a failed `transitionRun` outcome into the route's error.
 * Thrown INSIDE the `tenantTx` callback so the transaction rolls back and no
 * side effect (activity row, ledger, queue job) follows a lost race.
 * `illegal_transition` is a conflict (409) unless the route names its own code.
 */
export function assertTransitioned(o: TransitionOutcome, illegal: { status: number; message: string }): void {
  if (o.ok) return;
  if (o.reason === "not_found") throw new AppError(404, "Run not found");
  if (o.reason === "illegal_transition") throw new AppError(illegal.status, illegal.message);
  throw new AppError(409, "Run state changed concurrently; retry", undefined, RUN_NOT_READY);
}

/** Thrown inside the tx (so it rolls back) when the FRESH in-tx read shows RUNNING/RESUMING: someone else already resumed. */
export class AlreadyRunningError extends Error {}

/**
 * →RESUMING, then (dual write on) →RUNNING in the same transaction: RESUMING
 * projects onto status RUNNING, and the runner does not yet advance
 * RESUMING→RUNNING itself (ADR-0001 (e), 02c-4), so the writer does it here.
 * Off, the single write is the legacy `status = RUNNING`.
 */
export async function resumeToRunning(
  tx: RunTransitionClient,
  runId: string,
  tenantId: string,
  opts: { rejectIfAlreadyRunning: boolean; explicit?: boolean },
): Promise<{ from: JobState; cleared?: { completedAt: Date | null }; pause?: string[] }> {
  const illegal = { status: 409, message: "Run cannot be resumed from its current state" };
  const first = await transitionRun(tx, runId, "RESUMING", { tenantId, legacyUnchecked: true });
  assertTransitioned(first, illegal);
  // RUNNING→RESUMING is a legal edge (crash recovery), so the CAS above can WIN
  // against a request that already resumed the run. The decision must come from
  // this fresh in-tx read, not from the stale read outside the tx: roll back and
  // let the caller answer "already" (no second enqueue).
  if (opts.rejectIfAlreadyRunning && first.ok && (first.from === "RUNNING" || first.from === "RESUMING")) {
    throw new AlreadyRunningError();
  }
  if (first.ok) await askForBudget(tx, { tenantId, runId }, first.from);
  const left = await leaveToolPause(tx, runId, tenantId, async (db) =>
    !!opts.explicit && first.ok && first.from === "PAUSED" && noStepAtWork(db, runId, tenantId));
  const pause = left.length ? { pause: left } : {};
  if (isJobStateDualWriteEnabled()) {
    // A failed run that another provider takes over is going again: the end of its last try goes, as in /retry.
    // Read here, under the row lock of the write above: what the route read before may be older than that end.
    const cleared = first.ok && first.from === "FAILED" ? await endOfLastTry(tx, runId, tenantId) : undefined;
    assertTransitioned(await transitionRun(tx, runId, "RUNNING", { tenantId, ...(cleared ? { extra: { completedAt: null } } : {}) }), illegal);
    if (cleared && first.ok) return { from: first.from, cleared, ...pause };
  }
  return { from: first.ok ? first.from : "PAUSED", ...pause };
}

/**
 * A step beside the paused one may still be at work. A call that a dead worker never finished belongs to a step that is not
 * running any more, so it holds nothing. With the switch off this is a paused run like any other.
 */
export async function noStepAtWork(db: import("@prisma/client").Prisma.TransactionClient, runId: string, tenantId: string): Promise<boolean> {
  return process.env.RUN_TOOL_LOOP !== "true" ||
    !await db.runStep.count({ where: { runId, status: "RUNNING", run: { pipeline: { company: { tenantId } } } } });
}

/**
 * GOZ-03: the pause of the repeated tool guard ends when a person starts the run again, whatever the switch says now: left open it
 * would refuse the first tool of the run, now or once the switch is on again. Inside the transaction that moved the run.
 * Returns the pauses it ended, for the undo when the run could not be queued.
 */
export async function leaveToolPause(
  tx: unknown, runId: string, tenantId: string, allowed: (db: import("@prisma/client").Prisma.TransactionClient) => Promise<boolean> = async () => true,
): Promise<string[]> {
  if (!("runToolCompletion" in (tx as object))) return [];
  const db = tx as import("@prisma/client").Prisma.TransactionClient;
  const where = { tenantId, runId, reason: "repeated_tool", resumed: false };
  const events = (await db.runToolCompletion.findMany({ where, select: { eventId: true } })).map((row) => row.eventId);
  if (!events.length) return [];
  if (!await allowed(db)) throw new AppError(409, "Wait for tool checkpoints and resume explicitly", undefined, RUN_NOT_READY);
  await db.runToolCompletion.updateMany({ where: { ...where, eventId: { in: events } }, data: { resumed: true } });
  return events;
}

/**
 * OTO-02 (APPROVALS_WAIT with RUN_BUDGET_SOURCE, both default OFF): a run that waited kept no unused budget (spend-cap/run-budget.ts),
 * so it asks for it here, after its move and in the same transaction. A paused run asks too: it may have been paused while it waited.
 */
export async function askForBudget(tx: unknown, at: { tenantId: string; runId: string }, from: JobState): Promise<void> {
  if (!approvalsWait() || process.env.RUN_BUDGET_SOURCE !== "true" || (from !== "NEEDS_APPROVAL" && from !== "PAUSED")) return;
  const { admitWaitingRun } = await import("../spend-cap/run-budget");
  await admitWaitingRun(tx as import("@prisma/client").Prisma.TransactionClient, at);
}

/** The end time a new start is about to clear, for the undo. Only after this transaction has written the run (row lock). */
export async function endOfLastTry(tx: RunTransitionClient, runId: string, tenantId: string): Promise<{ completedAt: Date | null }> {
  const run = (await tx.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { completedAt: true } })) as
    { completedAt?: Date | null } | null;
  return { completedAt: run?.completedAt ?? null };
}

/** Where an undo should put a run that THIS request moved from `from` to RUNNING (never called for RUNNING/RESUMING). */
export function revertTarget(from: JobState): JobState {
  return from === "FAILED" || from === "NEEDS_APPROVAL" ? from : "PAUSED";
}

/**
 * BRA-P0-02c-3: `enqueueRun` threw AFTER the resume committed RUNNING. A RUNNING
 * run without a job can never be resumed again (/resume on RUNNING is a 400), so
 * move it back to where THIS request found it. Safe by construction: the write
 * lands only while the fresh in-tx read still shows RUNNING/RESUMING (our own
 * write) and is CAS-pinned to that status — a run that was cancelled, finished,
 * failed or re-paused in the meantime is never touched (both flag modes).
 * `from` is the state this request's own transition started from; if the run was
 * already RUNNING/RESUMING then, nothing of ours is undone. Returns whether the
 * run was actually put back (callers reopen the ledger only then). `pause`: the tool pauses this request ended; they hold again.
 */
export async function revertRunAfterEnqueueFailure(
  client: RunTransitionClient,
  runId: string,
  tenantId: string,
  from: JobState,
  extra?: TransitionOptions["extra"],
  pause: string[] = [],
): Promise<boolean> {
  if (from === "RUNNING" || from === "RESUMING") return false;
  const o = await transitionRun(client, runId, revertTarget(from), {
    tenantId,
    legacyUnchecked: true,
    onlyIfStatus: ["RUNNING"],
    ...(extra ? { extra } : {}),
  }).catch(() => null);
  const reverted = !!o && o.ok && !o.noop;
  if (reverted && pause.length) {
    await (client as import("@prisma/client").Prisma.TransactionClient).runToolCompletion.updateMany({
      where: { tenantId, runId, reason: "repeated_tool", eventId: { in: pause } }, data: { resumed: false },
    });
  }
  return reverted;
}
