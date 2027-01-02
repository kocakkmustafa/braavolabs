// GUV-03: one owner per run (RUN_SINGLE_OWNER, default off). See run-owner.md.
import type { Prisma } from "@prisma/client";
import type { NextFunction, Request, Response } from "express";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { wakeAfterClose } from "../../lib/lock-wake";
import { runWithTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import { approvalIdFromPauseError } from "../agent/approval-pause";
import { ResumeClaimError } from "../agent/resume-claim";
import { buildApprovalPauseMarker, readCheckpointMessages, readResumeClaim } from "../pipeline/approval-resume";
import { currentRunOwner, runAsOwner, type RunOwner } from "./owner-context";
import { ownRunStep } from "./own-run-step";
import { closeCardsOf, lockOpenCards } from "./ended-cards";
import { transitionRun } from "./transition";

export const runSingleOwnerEnabled = () => process.env.RUN_SINGLE_OWNER === "true";

/** Mutable so tests can shorten it. A lease holds for more than three missed renewals. */
export const OWNER_LEASE = { leaseMs: 90_000, renewMs: 20_000 };

export const OUTSIDE_UNKNOWN =
  "The worker stopped while an action outside Braavo was under way, so its result is not known. " +
  "It was not repeated. Check there whether it happened, then start the run again.";

/** The `reasoning` of a step that was cut off (parkSteps); executor.ts knows such a row by it. */
export const CUT_OFF = "The worker stopped before the step ended; another one continues it.";

export type TakeResult =
  | { kind: "taken"; owner: RunOwner }
  | { kind: "held"; waitMs: number }
  /** Not PENDING or RUNNING (it waits for a person, or is over), or not a run of this tenant. Nothing was changed. */
  | { kind: "idle" }
  /** The last worker was cut off inside an outside action. The run was ended here. */
  | { kind: "ended"; error: string; costUsd: number };

type Tx = Prisma.TransactionClient;
type Row = { status: string; hierarchical: boolean; steps: unknown; fence: number; dirty: boolean; waitMs: number; costUsd: unknown };

/** Locks the run, then reads it: the clock of the second statement starts after the wait for the lock. */
async function lockRun(tx: Tx, tenantId: string, runId: string): Promise<Row | undefined> {
  const locked = await tx.$queryRaw<unknown[]>`
    SELECT r.id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND c.tenant_id = ${tenantId} FOR NO KEY UPDATE OF r`;
  if (!locked.length) return undefined;
  const [row] = await tx.$queryRaw<Row[]>`
    SELECT r.status::text AS status, p.pipeline_type::text = 'HIERARCHICAL' AS hierarchical, p.steps, r.cost_usd AS "costUsd",
      r.owner_fence AS fence, r.owner_until IS NOT NULL AS dirty,
      GREATEST(0, COALESCE(CEIL(EXTRACT(EPOCH FROM r.owner_until - clock_timestamp()) * 1000), 0))::float8 AS "waitMs"
    FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND c.tenant_id = ${tenantId}`;
  return row;
}

async function setOwner(tx: Tx, tenantId: string, runId: string, row: Row): Promise<RunOwner> {
  await tx.$executeRaw`
    UPDATE runs r SET owner_fence = ${row.fence + 1}, owner_until = clock_timestamp() + ${OWNER_LEASE.leaseMs} * interval '1 millisecond'
    FROM pipelines p JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND p.id = r.pipeline_id AND c.tenant_id = ${tenantId}`;
  return { tenantId, runId, fence: row.fence + 1, takenOver: row.dirty };
}

/** Same order as the runner; such a step is bound to its attempt and asks its computer again (executor-worker.ts). */
function onComputer(steps: unknown, stepIndex: number): boolean {
  if (!Array.isArray(steps)) return false;
  const defs = (steps as { order?: number; config?: { executionHost?: unknown } | null }[])
    .map((s, idx) => ({ order: s?.order ?? idx, host: s?.config?.executionHost })).sort((a, b) => a.order - b.order);
  return defs[stepIndex]?.host === "computer";
}

/** Approvals the last saved turn asked for: the worker may have stopped between that save and the one that parks the step for them. */
export function askedInLastTurn(messages: ReturnType<typeof readCheckpointMessages>): string[] {
  const ids: string[] = [];
  for (const m of [...(messages ?? [])].reverse()) {
    if (m.role !== "tool") break;
    try {
      const { error } = JSON.parse(String(m.content)) as { error?: unknown };
      const id = typeof error === "string" ? approvalIdFromPauseError(error) : null;
      if (id) ids.unshift(id);
    } catch { /* a plain result */ }
  }
  return ids;
}

/**
 * Nobody works on the RUNNING steps of a run that is free: whoever did is gone, or lost it. They stop being RUNNING in the same
 * transaction that gives the run away, so every later write by the old worker (`status RUNNING` + its `startedAt`) finds no row.
 * Returns false when an outside action of a step that did not end well has no known result: the worker was cut off inside it, or the
 * step was stopped or failed before its turn could be saved. A person who starts the run again after that knows it (the note is gone then).
 */
async function parkSteps(tx: Tx, tenantId: string, runId: string, row: Row): Promise<boolean> {
  const rows = await tx.runStep.findMany({
    where: { runId, status: "RUNNING", ...ownRunStep(tenantId) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, stepIndex: true, name: true, output: true, transcript: true },
  });
  if (await tx.runStep.count({ where: { runId, status: { not: "COMPLETED" }, outsideActionAt: { not: null }, ...ownRunStep(tenantId) } })) return false;
  const seen = new Set<number>();
  for (const r of rows) {
    // The manager's own row carries its queue job; recordManagerDispatch decides about it.
    if (row.hierarchical && !r.name.startsWith("delegate:")) continue;
    const older = !row.hierarchical && seen.has(r.stepIndex);
    seen.add(r.stepIndex);
    // With its saved turns the step goes on from there; without them no turn was finished and it starts again.
    const messages = readCheckpointMessages(r.transcript);
    const goesOn = !row.hierarchical && !older && !onComputer(row.steps, r.stepIndex) && messages !== null;
    const approvalIds = [...new Set([...(readResumeClaim(r.output)?.approvalIds ?? []), ...askedInLastTurn(messages)])];
    await tx.runStep.updateMany({
      where: { id: r.id, status: "RUNNING", ...ownRunStep(tenantId) },
      data: older
        ? { status: "FAILED", error: "The worker stopped; a newer attempt of this step goes on.", completedAt: new Date() }
        : {
          status: "PENDING", startedAt: null, completedAt: null, error: null,
          reasoning: CUT_OFF,
          ...(goesOn ? { output: buildApprovalPauseMarker(approvalIds) as unknown as Prisma.InputJsonValue } : {}),
        },
    });
  }
  return true;
}

const failSteps = (tx: Tx, tenantId: string, runId: string, error: string) => tx.runStep.updateMany({
  where: { runId, status: "RUNNING", ...ownRunStep(tenantId) }, data: { status: "FAILED", error, completedAt: new Date() },
});

/** The person is told in this same transaction; what they start after it may act again. */
const forgetUnknown = (tx: Tx, tenantId: string, runId: string) => tx.runStep.updateMany({
  where: { runId, outsideActionAt: { not: null }, ...ownRunStep(tenantId) }, data: { outsideActionAt: null },
});

/** What the run has cost by its rows: the run's own figure is only written when a step ends, a manager's when it closes. */
async function costSoFar(tx: Tx, tenantId: string, runId: string, recorded: number): Promise<number> {
  const rows = await tx.runStep.findMany({ where: { runId, ...ownRunStep(tenantId) }, select: { costUsd: true, name: true, status: true, transcript: true } });
  const steps = rows.reduce((sum, r) => sum + Math.max(0, Number(r.costUsd ?? 0) || 0), 0);
  const manager = rows.filter((r) => r.name === "manager:dispatch" && r.status === "RUNNING")
    .map((r) => Number((r.transcript as { managerUsage?: { costUsd?: unknown } } | null)?.managerUsage?.costUsd));
  return Math.max(recorded, steps, ...manager.filter((n) => Number.isFinite(n)));
}

/** Ends a run nobody owns and raises its number, so that a worker which comes back late changes nothing any more. Returns its cost, or null. */
async function endRun(tx: Tx, tenantId: string, runId: string, row: Row, error: string, reason: string,
  cardsClosed: () => void): Promise<number | null> {
  const costUsd = await costSoFar(tx, tenantId, runId, Number(row.costUsd ?? 0));
  const o = await transitionRun(tx, runId, "FAILED", {
    tenantId, legacyUnchecked: true, onlyIfStatus: ["PENDING", "RUNNING"], extra: { error, completedAt: new Date(), costUsd },
  });
  if (!o.ok || o.noop) return null;
  if (await closeCardsOf(tx, tenantId, runId, "FAILED")) cardsClosed();
  await failSteps(tx, tenantId, runId, error);
  if (error === OUTSIDE_UNKNOWN) await forgetUnknown(tx, tenantId, runId);
  await tx.run.updateMany({
    where: { id: runId, pipeline: { company: { tenantId } } }, data: { ownerFence: { increment: 1 }, ownerUntil: null, ownerSweeps: 0 },
  });
  await tx.activityLog.create({ data: { tenantId, actor: "system", action: "run.failed", resource: "run", resourceId: runId, details: { reason } } });
  return costUsd;
}

/** Takes a run for one worker: of several at once exactly one gets it. */
export function takeRun(tenantId: string, runId: string): Promise<TakeResult> {
  return runWithTenant(tenantId, async () => {
    let closed = false;
    const taken = await tenantTx(async (tx): Promise<TakeResult> => {
      await lockOpenCards(tx, tenantId, runId); // it may end the run below; approval before run, as a decision does
      const row = await lockRun(tx, tenantId, runId);
      if (!row || (row.status !== "PENDING" && row.status !== "RUNNING")) return { kind: "idle" };
      if (row.waitMs > 0) return { kind: "held", waitMs: row.waitMs };
      if (!await parkSteps(tx, tenantId, runId, row)) {
        const costUsd = await endRun(tx, tenantId, runId, row, OUTSIDE_UNKNOWN, "outside_action_unknown", () => { closed = true; });
        if (costUsd === null) throw new Error("Run could not be ended");
        return { kind: "ended", error: OUTSIDE_UNKNOWN, costUsd };
      }
      return { kind: "taken", owner: await setOwner(tx, tenantId, runId, row) };
    });
    if (closed) wakeAfterClose(tenantId);
    return taken;
  });
}

/** Ends a run the sweep queued again and again in vain, and returns its cost. Null: it changed meanwhile (`still` no longer fits). */
export function endOrphan(tenantId: string, runId: string, fence: number, still: Prisma.RunWhereInput, error: string): Promise<number | null> {
  return runWithTenant(tenantId, async () => {
    let closed = false;
    const costUsd = await tenantTx(async (tx) => {
      await lockOpenCards(tx, tenantId, runId);
      const row = await lockRun(tx, tenantId, runId);
      if (!row || row.fence !== fence || row.waitMs > 0) return null;
      if (!await tx.run.count({ where: { ...still, id: runId, pipeline: { company: { tenantId } } } })) return null;
      return endRun(tx, tenantId, runId, row, error, "run_orphaned", () => { closed = true; });
    });
    if (closed) wakeAfterClose(tenantId);
    return costUsd;
  });
}

/** Longer ownership, or false: another worker took the run. Never revives a run this worker already gave back. */
async function renew(o: RunOwner): Promise<boolean> {
  return runWithTenant(o.tenantId, () => tenantTx(async (tx) => await tx.$executeRaw`
    UPDATE runs r SET owner_until = clock_timestamp() + ${OWNER_LEASE.leaseMs} * interval '1 millisecond'
    FROM pipelines p JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${o.runId} AND p.id = r.pipeline_id AND c.tenant_id = ${o.tenantId}
      AND r.owner_fence = ${o.fence} AND r.owner_until IS NOT NULL` === 1));
}

/** True while this worker may start new work on the run; it then has the whole lease for it. Always true without an owner. */
export async function stillOwnsRun(runId: string): Promise<boolean> {
  const owner = currentRunOwner(runId);
  return !owner || renew(owner);
}

/** What to throw when a turn could not be saved: lost, or (still the owner) a failed write. */
export const unsavedTurn = async (runId: string): Promise<ResumeClaimError> =>
  new ResumeClaimError(!await stillOwnsRun(runId).catch(() => true));

async function giveBack(o: RunOwner): Promise<void> {
  await runWithTenant(o.tenantId, () => tenantTx((tx) => tx.$executeRaw`
    UPDATE runs r SET owner_until = NULL, owner_sweeps = CASE WHEN r.status = 'RUNNING' THEN r.owner_sweeps ELSE 0 END
    FROM pipelines p JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${o.runId} AND p.id = r.pipeline_id AND c.tenant_id = ${o.tenantId} AND r.owner_fence = ${o.fence}`));
}

/** Works as the owner, keeps the ownership alive meanwhile and gives it back however the work ends. */
export async function workAsOwner<T>(owner: RunOwner, fn: () => Promise<T>): Promise<T> {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    renew(owner)
      .then((mine) => {
        if (mine) return;
        clearInterval(timer);
        logger.warn({ runId: owner.runId, fence: owner.fence }, "Run owner: another worker took this run");
      })
      .catch((err) => logger.warn({ runId: owner.runId, err: (err as Error)?.name }, "Run owner: renewal failed, tried again"))
      .finally(() => { busy = false; });
  }, OWNER_LEASE.renewMs);
  timer.unref?.();
  try {
    return await runAsOwner(owner, fn);
  } finally {
    clearInterval(timer);
    // Not given back = it runs out by itself.
    await giveBack(owner).catch(() => giveBack(owner))
      .catch((err) => logger.warn({ runId: owner.runId, err: (err as Error)?.name }, "Run owner: could not give the run back"));
  }
}

/** For a write inside a transaction of its own: locks the run and says whether it is still this worker's. True without an owner. */
export async function ownsRunIn(tx: Tx, runId: string): Promise<boolean> {
  const o = currentRunOwner(runId);
  if (!o) return true;
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT r.id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND c.tenant_id = ${o.tenantId} AND r.owner_fence = ${o.fence} FOR NO KEY UPDATE OF r`;
  return rows.length === 1;
}

/** The reason a paid call may not start when this worker lost the run. The caller already holds a lock on the run row. */
export async function lostRunRefusal(tx: Tx, runId: string): Promise<string | null> {
  const o = currentRunOwner(runId);
  if (!o || await tx.run.count({ where: { id: runId, ownerFence: o.fence, pipeline: { company: { tenantId: o.tenantId } } } })) return null;
  return "another worker has the run; the action was not run";
}

/** A write that must not land once another worker has the run (ResumeClaimError, lost). Without an owner: the plain client, as before. */
export function ownedWrite<T>(runId: string, write: (db: Tx) => Promise<T>): Promise<T> {
  const o = currentRunOwner(runId);
  if (!o) return write(prisma as unknown as Tx);
  return runWithTenant(o.tenantId, () => tenantTx(async (tx) => {
    if (!await ownsRunIn(tx, runId)) throw new ResumeClaimError(true);
    return write(tx);
  }));
}

/** The run's cost so far. False: another worker has the run and nothing was written. */
export async function saveRunCost(runId: string, costUsd: number): Promise<boolean> {
  const o = currentRunOwner(runId);
  if (!o) {
    await prisma.run.update({ where: { id: runId }, data: { costUsd } });
    return true;
  }
  const { count } = await prisma.run.updateMany({
    where: { id: runId, ownerFence: o.fence, pipeline: { company: { tenantId: o.tenantId } } }, data: { costUsd },
  });
  return count === 1;
}

/** Built-in tools that only read, or that keep their own record of what ran. Anything else may leave a trace somewhere. */
const NO_TRACE = new Set([
  "delegate", "ask_user", "get_github_pr_status", "get_github_branch_status", "list_webhook_targets", "list_external_automations", "fetch_metrics",
  "compare_performance", "recall_memory", "crm_search_contacts", "social_get_analytics", "knowledge_base_search",
]);

/**
 * Directly before a tool runs: notes on the step that an outside action begins. The saved turn clears it (persistTurnCheckpoint). If the
 * worker is gone in between, nobody can know whether the action happened, and the next owner ends the run instead of repeating it.
 * `delegated`: the manager may word the task differently when it is asked again, so its row carries the note too, until the turn of the
 * manager that holds the result is saved.
 */
export async function noteOutsideAction(
  runId: string | null | undefined, stepId: string | null | undefined, tool: string, dynamic = false, delegated = false,
): Promise<void> {
  const o = currentRunOwner(runId);
  if (!o || (!dynamic && NO_TRACE.has(tool))) return;
  await ownedWrite(o.runId, async (tx) => {
    const mark = (where: Prisma.RunStepWhereInput) => tx.runStep.updateMany({
      where: { ...where, runId: o.runId, status: "RUNNING", ...ownRunStep(o.tenantId) }, data: { outsideActionAt: new Date() },
    });
    if ((await mark({ id: stepId ?? "" })).count !== 1) throw new ResumeClaimError(true);
    if (delegated && (await mark({ stepIndex: 0, name: "manager:dispatch" })).count !== 1) throw new ResumeClaimError(true);
  }).catch((err) => {
    if (err instanceof ResumeClaimError) throw err;
    // Not a tool error the model may answer by asking again: what came before in this turn may have run and is not saved yet.
    logger.error({ runId: o.runId, tool, err: (err as Error)?.name }, "Run owner: the note before an outside action could not be written");
    throw new ResumeClaimError(false);
  });
}

/** The turn with its results is saved in the same write. Empty without an owner. */
export const outsideActionSaved = (runId: string | null | undefined): { outsideActionAt?: null } =>
  currentRunOwner(runId) ? { outsideActionAt: null } : {};

const RERUN_UNKNOWN =
  "The last rerun was cut off while an action outside Braavo was under way, so its result is not known. Check there whether it happened, then rerun the step.";

/** A step rerun works outside the queue; it owns the run like a worker does. */
export async function rerunAsOwner<T>(tenantId: string, runId: string, fn: () => Promise<T>): Promise<T> {
  if (!runSingleOwnerEnabled()) return fn();
  const owner = await runWithTenant(tenantId, () => tenantTx(async (tx): Promise<RunOwner | null> => {
    const row = await lockRun(tx, tenantId, runId);
    if (!row) throw new AppError(404, "Run step not found");
    if (row.waitMs > 0) throw new AppError(409, "This run is being worked on; try again when it has stopped", undefined, "RUN_BUSY");
    if (row.dirty) {
      if (row.status === "PAUSED" || row.status === "WAITING_APPROVAL") {
        throw new AppError(409, "This run was cut off while it was waiting; continue or stop the run first, then rerun the step", undefined, "RUN_RECOVERING");
      }
      if (row.status === "PENDING" || row.status === "RUNNING") {
        throw new AppError(409, "This run was cut off and is being recovered; rerun the step after that", undefined, "RUN_RECOVERING");
      }
      // An earlier rerun of a finished run was cut off. Inside an outside action: this request only says so, the next one runs.
      const unknown = await tx.runStep.count({ where: { runId, status: "RUNNING", outsideActionAt: { not: null }, ...ownRunStep(tenantId) } });
      await failSteps(tx, tenantId, runId, unknown ? RERUN_UNKNOWN : "The rerun was cut off.");
      if (unknown) {
        await forgetUnknown(tx, tenantId, runId);
        await tx.run.updateMany({ where: { id: runId, pipeline: { company: { tenantId } } }, data: { ownerFence: { increment: 1 }, ownerUntil: null } });
        return null;
      }
    }
    return setOwner(tx, tenantId, runId, row);
  }));
  if (!owner) throw new AppError(409, RERUN_UNKNOWN, undefined, "RERUN_UNKNOWN");
  return workAsOwner(owner, fn);
}

type Handler = (req: Request<{ id: string }>, res: Response, next: NextFunction) => Promise<void>;

/** The step rerun route as owner of the step's run. A step of nobody or of another tenant goes on to the handler's own 404. */
export const rerunOwned = (handler: Handler): Handler => async (req, res, next) => {
  if (!runSingleOwnerEnabled()) return handler(req, res, next);
  try {
    const { tenantId } = req.auth!;
    const step = await prisma.runStep.findFirst({ where: { id: req.params.id, ...ownRunStep(tenantId) }, select: { runId: true } });
    await (step ? rerunAsOwner(tenantId, step.runId, () => handler(req, res, next)) : handler(req, res, next));
  } catch (err) { next(err); }
};
