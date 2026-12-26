// ENT-06 e (BRA-489): what a step rerun (POST /runs/steps/:id/rerun) must do about money. The route runs the step
// outside the runner, so nobody else asks the monthly limits or adds the cost to the run. Behind RUN_BUDGET_SOURCE
// or PROVIDER_SPEND_CAP, whose limits count the run cost too (both default OFF: both functions return at once, the route behaves as before). See run-budget.md, "Step reruns".
import { ownerWhere } from "../run/owner-context";
import type { RerunStand } from "../run/rerun-stand";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { checkMonth, monthCheckEnabled, RUN_BUDGET_UNREADABLE } from "./run-budget";
import { SPEND_STOPPED, SPEND_STOPPED_STATUS } from "./spend-stop";

const sourceOn = () => process.env.RUN_BUDGET_SOURCE === "true" || process.env.PROVIDER_SPEND_CAP === "true";

type Step = { id: string; runId: string; stepIndex: number; createdAt: Date };

/**
 * Before the row is taken: only the newest attempt of a step can run again (else two requests, one per row, run it twice), and only
 * while the monthly limits have room. Throws 409 or 402; writes nothing.
 */
export async function admitStepRerun(tenantId: string, step: Step, spentUsd: number): Promise<void> {
  if (!sourceOn()) return;
  const attempts = await prisma.runStep.findMany({
    where: { runId: step.runId, stepIndex: step.stepIndex, id: { not: step.id }, createdAt: { gte: step.createdAt }, run: { pipeline: { company: { tenantId } } } },
    select: { id: true, createdAt: true },
  });
  if (attempts.some(a => a.createdAt > step.createdAt || a.id > step.id)) {
    throw new AppError(409, "This step has a newer attempt; rerun that one", undefined, "STEP_ATTEMPT_SUPERSEDED");
  }
  if (!monthCheckEnabled()) return;
  const committedMicros = Math.round(spentUsd * 1_000_000);
  const month = await tenantTx(tx => checkMonth(tx, { tenantId, runId: step.runId, needMicros: 0, committedMicros, reserve: false }));
  if (month.ok) return;
  if (month.level) throw new AppError(SPEND_STOPPED_STATUS, "Spend limit reached", { scope: month.level }, SPEND_STOPPED);
  throw new AppError(409, "The step was not rerun: the monthly spend cannot be read.", undefined, RUN_BUDGET_UNREADABLE);
}

/**
 * After the step ran: add what the rerun paid to the run cost. Its row alone would hide run cost that no step explains. A step another
 * worker finished is already in that worker's run. Best effort: the row has the cost, the answer to the caller stands.
 * `stand`: the run was over when the person asked. If it was started again meanwhile, that pass began with the costs of all rows, this
 * one's included as far as it was written: adding would count it twice. Then the run cost is only raised to what its rows say
 * and `unexplainedUsd`, the run cost that no row explained when the person asked (a manager's own turns).
 */
export async function addRerunCost(
  tenantId: string, runId: string, result: { stepId: string; costUsd: number; priorPortionUsd?: number; lateCompleted?: boolean; lostOwnership?: boolean },
  stand?: RerunStand, unexplainedUsd = 0,
): Promise<void> {
  if (!sourceOn() || !result.stepId || result.lateCompleted || result.lostOwnership) return;
  const paid = result.costUsd - (result.priorPortionUsd ?? 0);
  if (!Number.isFinite(paid) || paid <= 0) return;
  try {
    // An unset cost is 0 here: NULL + x stays NULL in the database.
    // A worker that took the run meanwhile has counted the step's row.
    const where = { id: runId, pipeline: { company: { tenantId } }, ...ownerWhere(runId) };
    await tenantTx(async tx => {
      const as = { ...where, ...(stand ? { status: stand.status, completedAt: stand.completedAt } : {}) };
      const { count } = await tx.run.updateMany({ where: { ...as, costUsd: null }, data: { costUsd: paid } });
      if (count > 0 || (await tx.run.updateMany({ where: as, data: { costUsd: { increment: paid } } })).count > 0 || !stand) return;
      const rows = (await tx.runStep.aggregate({ where: { runId, costUsd: { gte: 0, lt: 100_000 }, run: { pipeline: { company: { tenantId } } } }, _sum: { costUsd: true } }))._sum.costUsd;
      if (!rows) return;
      const known = rows.plus(Math.max(0, unexplainedUsd));
      await tx.run.updateMany({ where: { ...where, OR: [{ costUsd: null }, { costUsd: { lt: known } }] }, data: { costUsd: known } });
    });
  } catch (err) {
    logger.warn({ runId, stepId: result.stepId, err: err instanceof Error ? err.name : "unknown" }, "step rerun: its cost could not be added to the run");
  }
}
