import type { Prisma } from "@prisma/client";
import { readCheckpointMessages } from "../pipeline/approval-resume";
import { lockRun } from "./lock";
import { ownRunStep } from "./own-run-step";

/**
 * A step a person asked to repeat (`POST /runs/steps/:id/rerun`) works on a row of its own. Paused, or waiting for an approval, that
 * attempt is PENDING until the run goes on. A run that was stopped for good never goes on, so its attempt ends with it.
 */
export const RUN_CANCELLED = "The run was cancelled.";
export const RUN_STOPPED = "The run was stopped.";
export const NOT_BEGUN = "The run was not at work when this step was to begin, so nothing was done.";

const ended = (error: string) => ({ status: "FAILED" as const, reasoning: `Step failed: ${error}`, error, completedAt: new Date() });

/** Structural, as RunTransitionClient: a transaction, the plain client, or a test's stand-in without steps. */
export interface StepClient {
  runStep?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    findMany?(args: any): PromiseLike<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateMany?(args: any): PromiseLike<{ count: number }>;
  };
}

/**
 * For whoever just stopped the run, in the same transaction. Only an attempt with an earlier one of the same step: a step that was
 * parked in its first attempt stays as it is. Writes nothing when no such attempt waits.
 */
export async function endWaitingRepeats(db: StepClient, tenantId: string, runId: string, error: string): Promise<void> {
  if (!db.runStep?.findMany || !db.runStep.updateMany) return;
  const rows = ((await db.runStep.findMany({
    where: { runId, ...ownRunStep(tenantId) }, select: { id: true, status: true, stepIndex: true, name: true, createdAt: true },
  })) ?? []) as Array<{ id: string; status: string; stepIndex: number; name: string; createdAt: Date }>;
  // The earlier row is RUNNING as long as the request that repeats it works (run/router.ts).
  const ids = rows.filter((row) => row.status === "PENDING" && rows.some((old) => old.status !== "PENDING" &&
    old.stepIndex === row.stepIndex && old.name === row.name && old.createdAt < row.createdAt)).map((row) => row.id);
  if (ids.length > 0) await db.runStep.updateMany({ where: { id: { in: ids }, status: "PENDING", ...ownRunStep(tenantId) }, data: ended(error) });
}

/**
 * Right after a repeated step was parked: a stop that came between its last look at the run and the park did not see it waiting. The
 * lock waits for such a stop to commit. Returns the reason when the attempt is over.
 */
export async function endRepeatOfStoppedRun(
  tx: Prisma.TransactionClient, { tenantId, runId, stepId }: { tenantId: string; runId: string; stepId: string },
): Promise<string | null> {
  await lockRun(tx, runId, tenantId);
  const run = await tx.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
  const error = run?.status === "CANCELLED" ? RUN_CANCELLED
    : run?.status === "FAILED" && await tx.activityLog.count({ where: { tenantId, resourceId: runId, action: "governance.hard_stop" } }) > 0 ? RUN_STOPPED : null;
  if (error) await tx.runStep.updateMany({ where: { id: stepId, runId, status: "PENDING", ...ownRunStep(tenantId) }, data: ended(error) });
  return error;
}

/**
 * Has the model answered at least once in these saved turns? Without that there is nothing to go on from. The messages themselves say
 * it: a leg can begin with the turns of an earlier one and a counter of zero.
 */
export const hasAnswer = (transcript: unknown): boolean => readCheckpointMessages(transcript)?.some((m) => m.role === "assistant") ?? false;
