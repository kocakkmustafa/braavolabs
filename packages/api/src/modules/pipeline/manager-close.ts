import { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { writeLifecycle } from "../run/write-lifecycle";
import { lockOpenCards, tellHeld } from "../run/ended-cards";
import { ownRunStep } from "../run/own-run-step";
import { ownsRunIn } from "../run/run-owner";

export type ManagerOutcome =
  | { kind: "park"; checkpoint?: Prisma.InputJsonValue }
  | { kind: "answer"; text: string }
  | { kind: "failure"; error: string };

type CloseManager = {
  runId: string;
  tenantId: string;
  managerId: string;
  id: string;
  startedAt: Date;
  costUsd: number;
  promptTokens: number | null;
  completionTokens: number | null;
  outcome: ManagerOutcome;
  observedStop?: boolean;
};

class ClaimReplaced extends Error {}

/**
 * Take the run write before the step write, in the same order as acquisition.
 * If the original claim no longer matches, rolling back the transaction also
 * rolls back the run transition, receipt and cost. A DB outage must propagate.
 */
export async function closeManagerDispatch(args: CloseManager): Promise<boolean> {
  const { id, runId, managerId, tenantId, startedAt, outcome, costUsd } = args;
  try {
    const ended = await tenantTx(async (tx) => {
      if (outcome.kind !== "park" && !args.observedStop) await lockOpenCards(tx, tenantId, runId); // before the run, as a decision does
      if (!await ownsRunIn(tx, runId)) throw new ClaimReplaced(); // GUV-03
      // Raise only, before the lifecycle write reads the row for its receipt: the run may already show more than this manager knows
      // of (an amount settled in between, a last write of the manager before it).
      if (costUsd > 0 || (outcome.kind !== "park" && !args.observedStop)) {
        await tx.run.updateMany({
          where: {
            id: runId, pipeline: { company: { tenantId } },
            OR: [{ costUsd: null }, { costUsd: { lt: costUsd } }],
          },
          data: { costUsd },
        });
      }
      const landed = outcome.kind !== "park" && !args.observedStop &&
        await writeLifecycle(runId, tenantId, outcome.kind === "failure" ? "FAILED" : "COMPLETED", {
          ...(outcome.kind === "failure" ? { error: outcome.error } : { output: { text: outcome.text } }),
          completedAt: new Date(),
        }, { onlyIfStatus: ["RUNNING"], tx });

      // A pause can win the race after the last provider response. Keep that
      // answer (or failure) distinct from a resumable conversation. The next
      // delivery only has to finish the run, never pay for another response.
      const checkpoint = outcome.kind === "park" ? outcome.checkpoint : { managerResult: outcome };
      try {
        await tx.runStep.update({
          where: {
            id, runId, agentId: managerId, stepIndex: 0, name: "manager:dispatch",
            status: "RUNNING", startedAt, ...ownRunStep(tenantId),
          },
          data: {
            promptTokens: args.promptTokens, completionTokens: args.completionTokens,
            error: landed && outcome.kind === "failure" ? outcome.error.slice(0, 500) : null,
            ...(landed ? {
              status: outcome.kind === "failure" ? "FAILED" : "COMPLETED",
              transcript: Prisma.DbNull, completedAt: new Date(),
            } : { status: "PENDING", ...(checkpoint ? { transcript: checkpoint } : {}) }),
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") throw new ClaimReplaced();
        throw err;
      }
      return landed;
    });
    if (!ended && outcome.kind === "answer" && !args.observedStop) await tellHeld(runId, tenantId);
    return ended;
  } catch (err) {
    if (err instanceof ClaimReplaced) return false;
    throw err;
  }
}
