import type { Prisma } from "@prisma/client";
import { readCheckpointMessages } from "../pipeline/approval-resume";
import { lockRun } from "./lock";
import { ownRunStep } from "./own-run-step";

/**
 * A step that was paused, handed over or waits for an approval is PENDING until the run goes on. A run that was cancelled or stopped
 * hard never goes on, so every such step ends with it. Nor does one that is done: there an attempt a person asked to repeat
 * (`POST /runs/steps/:id/rerun`, a row of its own) ends. A run that FAILED without a hard stop can be started again (retry, another
 * provider) and then goes on with the attempt: there it is kept.
 */
export const RUN_CANCELLED = "The run was cancelled.";
export const RUN_STOPPED = "The run was stopped.";
export const RUN_CHANGED = "The run changed while this step was being repeated.";
export const REPLACED = "A newer attempt of this step was begun.";
export const NOT_BEGUN = "The run was not at work when this step was to begin, so nothing was done.";

const ended = (error: string) => ({ status: "FAILED" as const, reasoning: `Step failed: ${error}`, error, completedAt: new Date() });

/** Structural, as RunTransitionClient: a transaction, the plain client, or a test's stand-in without steps. */
export interface StepClient {
  runStep?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    count?(args: any): PromiseLike<number>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    findMany?(args: any): PromiseLike<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateMany?(args: any): PromiseLike<{ count: number }>;
  };
}

/** For whoever just cancelled the run or stopped it hard, in the same transaction: no step of it waits any more, its first attempt included. */
export async function endWaitingSteps(db: StepClient, tenantId: string, runId: string, error: string): Promise<void> {
  await db.runStep?.updateMany?.({ where: { runId, status: "PENDING", ...ownRunStep(tenantId) }, data: ended(error) });
}

/**
 * A worker began the step on a new row (after a handoff, or because the older attempt had no answer to go on from): the older attempts
 * that waited are put aside. Not FAILED: the run goes on, and the loop stop counts failed steps. Like the worker (pipeline/goes-on.ts)
 * it asks for the place of the step, not for its name. What they cost and their turns stay. No time of an end, as while they waited: a
 * signed step that was begun anew is still open (pipeline/ordered-review.ts asks for that time).
 */
export async function beginInPlaceOf(
  db: StepClient, tenantId: string, begun: { runId: string; stepIndex: number; id: string; createdAt: Date },
): Promise<void> {
  await db.runStep?.updateMany?.({
    where: { runId: begun.runId, stepIndex: begun.stepIndex, id: { not: begun.id }, createdAt: { lte: begun.createdAt }, status: "PENDING", ...ownRunStep(tenantId) },
    data: { ...ended(REPLACED), status: "ROLLED_BACK", completedAt: null },
  });
}

/** The waiting attempts of this run with an earlier one of the same step. A step that was parked in its first attempt is not among them. */
async function waitingRepeats(db: StepClient, tenantId: string, runId: string) {
  // Nearly every run ends with nothing waiting: its rows are only read when one does.
  if (!await db.runStep?.count?.({ where: { runId, status: "PENDING", ...ownRunStep(tenantId) } })) return [];
  const rows = ((await db.runStep?.findMany?.({
    where: { runId, ...ownRunStep(tenantId) }, select: { id: true, status: true, stepIndex: true, name: true, createdAt: true },
  })) ?? []) as Array<{ id: string; status: string; stepIndex: number; name: string; createdAt: Date }>;
  const same = (a: typeof rows[number], b: typeof rows[number]) => a.stepIndex === b.stepIndex && a.name === b.name;
  // The earlier row is RUNNING as long as the request that repeats it works (run/router.ts).
  return rows.filter((row) => row.status === "PENDING" && rows.some((old) => old.status !== "PENDING" && same(old, row) && old.createdAt < row.createdAt))
    .map((row) => ({ id: row.id, replaced: rows.some((next) => same(next, row) && next.createdAt > row.createdAt) }));
}

const end = async (db: StepClient, tenantId: string, ids: string[], error: string): Promise<void> => {
  if (ids.length > 0) await db.runStep?.updateMany?.({ where: { id: { in: ids }, status: "PENDING", ...ownRunStep(tenantId) }, data: ended(error) });
};

/** For whoever just ended the run as done, in the same transaction. Writes nothing when no repeated attempt waits. */
export async function endWaitingRepeats(db: StepClient, tenantId: string, runId: string, error: string): Promise<void> {
  await end(db, tenantId, (await waitingRepeats(db, tenantId, runId)).map((row) => row.id), error);
}

/** On a run that FAILED: only the attempts with a newer one of the same step. Whoever starts the run again goes on with the newest. */
export async function endReplacedRepeats(db: StepClient, tenantId: string, runId: string): Promise<void> {
  await end(db, tenantId, (await waitingRepeats(db, tenantId, runId)).filter((row) => row.replaced).map((row) => row.id), REPLACED);
}

/** Why nobody goes on with this run: it was cancelled or stopped hard. The lock waits for a stop that is being written. */
async function stoppedForGood(tx: Prisma.TransactionClient, tenantId: string, runId: string): Promise<{ status?: string; error: string | null }> {
  await lockRun(tx, runId, tenantId);
  const status = (await tx.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } }))?.status;
  const error = status === "CANCELLED" ? RUN_CANCELLED
    : status === "FAILED" && await tx.activityLog.count({ where: { tenantId, resourceId: runId, action: "governance.hard_stop" } }) > 0 ? RUN_STOPPED : null;
  return { status, error };
}

/**
 * Right after a step was parked, by a person's rerun or by a worker: between its last look at the run and the park the run may have been
 * stopped; that ends it. A repeated attempt also ends when the run was finished, or when another worker has begun the step on a newer
 * row. None of them saw this attempt waiting, and nobody goes on with it. Returns the reason when it is over.
 */
export async function endStepNobodyTakes(
  tx: Prisma.TransactionClient, { tenantId, runId, stepId }: { tenantId: string; runId: string; stepId: string },
): Promise<string | null> {
  const run = await stoppedForGood(tx, tenantId, runId);
  const repeat = run.error ? undefined : (await waitingRepeats(tx, tenantId, runId)).find((row) => row.id === stepId);
  const error = run.error ?? (repeat && (run.status === "COMPLETED" || repeat.replaced) ? RUN_CHANGED : null);
  if (error) await end(tx, tenantId, [stepId], error);
  return error;
}

/** The same for a manager and its delegations, after the manager's row was parked. */
export async function endStepsOfStoppedRun(tx: Prisma.TransactionClient, tenantId: string, runId: string): Promise<void> {
  const { error } = await stoppedForGood(tx, tenantId, runId);
  if (error) await endWaitingSteps(tx, tenantId, runId, error);
}

/**
 * Has the model answered at least once in these saved turns? Without that there is nothing to go on from. The messages themselves say
 * it: a leg can begin with the turns of an earlier one and a counter of zero.
 */
export const hasAnswer = (transcript: unknown): boolean => readCheckpointMessages(transcript)?.some((m) => m.role === "assistant") ?? false;
