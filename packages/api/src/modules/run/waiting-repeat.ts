import type { Prisma } from "@prisma/client";
import { readCheckpointMessages } from "../pipeline/approval-resume";
import { lockRun } from "./lock";
import { ownRunStep } from "./own-run-step";

/**
 * A step a person asked to repeat (`POST /runs/steps/:id/rerun`) works on a row of its own. Paused, or waiting for an approval, that
 * attempt is PENDING until the run goes on. A run that is over for good never goes on, so its attempt ends with it. A run that FAILED
 * without a hard stop can be started again (retry, another provider) and then goes on with the attempt: there it is kept.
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

/** For whoever just ended the run, in the same transaction. Writes nothing when no repeated attempt waits. */
export async function endWaitingRepeats(db: StepClient, tenantId: string, runId: string, error: string): Promise<void> {
  await end(db, tenantId, (await waitingRepeats(db, tenantId, runId)).map((row) => row.id), error);
}

/** On a run that FAILED: only the attempts with a newer one of the same step. Whoever starts the run again goes on with the newest. */
export async function endReplacedRepeats(db: StepClient, tenantId: string, runId: string): Promise<void> {
  await end(db, tenantId, (await waitingRepeats(db, tenantId, runId)).filter((row) => row.replaced).map((row) => row.id), REPLACED);
}

/**
 * Right after a step was parked, by a person's rerun or by a worker that went on with one: between its last look at the run and the
 * park the run may have been stopped or finished, or another worker may have begun the step on a newer row. None of them saw this
 * attempt waiting, and nobody goes on with it. The lock waits for a stop that is being written. Returns the reason when it is over.
 */
export async function endRepeatNobodyTakes(
  tx: Prisma.TransactionClient, { tenantId, runId, stepId }: { tenantId: string; runId: string; stepId: string },
): Promise<string | null> {
  if (!(await waitingRepeats(tx, tenantId, runId)).some((row) => row.id === stepId)) return null;
  await lockRun(tx, runId, tenantId);
  const run = await tx.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
  const error = run?.status === "CANCELLED" ? RUN_CANCELLED
    : run?.status === "FAILED" && await tx.activityLog.count({ where: { tenantId, resourceId: runId, action: "governance.hard_stop" } }) > 0 ? RUN_STOPPED
    : run?.status === "COMPLETED" || (await waitingRepeats(tx, tenantId, runId)).some((row) => row.id === stepId && row.replaced) ? RUN_CHANGED : null;
  if (error) await end(tx, tenantId, [stepId], error);
  return error;
}

/**
 * Has the model answered at least once in these saved turns? Without that there is nothing to go on from. The messages themselves say
 * it: a leg can begin with the turns of an earlier one and a counter of zero.
 */
export const hasAnswer = (transcript: unknown): boolean => readCheckpointMessages(transcript)?.some((m) => m.role === "assistant") ?? false;
