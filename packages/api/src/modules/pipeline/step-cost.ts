/**
 * BRA-335 PR-1: the ONE write the failure and cut exits of a step use for the cost it already paid.
 * Only ever RAISES the cost on the row (written = max(existing, new)): the conditional update matches a row that has no cost or a lower
 * one, so a smaller figure, a retry or a stale read can never lower what is recorded. An amount that is not a finite number > 0 writes
 * nothing (never a 0 over an existing cost). The update is tenant-scoped (the row must belong to the acting tenant's pipeline).
 * Best effort: a database error is logged, never thrown (the step's own outcome is not changed by a failed accounting write).
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";

export async function writeStepCostFloor(runStepId: string, tenantId: string, usd: number): Promise<void> {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return;
  try {
    await prisma.runStep.updateMany({
      where: {
        id: runStepId,
        run: { pipeline: { company: { tenantId } } },
        OR: [{ costUsd: null }, { costUsd: { lt: usd } }],
      },
      data: { costUsd: usd },
    });
  } catch (err) {
    logger.warn({ runStepId, err }, "step cost floor write failed (non-fatal)");
  }
}
