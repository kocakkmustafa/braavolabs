import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { ownRunStep } from "../run/own-run-step";
import { askedInLastTurn, ownedWrite } from "../run/run-owner";
import { buildApprovalPauseMarker, readApprovalPauseMarker, readCheckpointMessages, readResumeClaim } from "./approval-resume";

/** The handoff this step goes on under: the row it left is not a leg of it. */
export interface HandoffLeg { leftStepId: string | null; claimedAt: Date | null }

const turnsOf = (transcript: unknown): number =>
  readCheckpointMessages(transcript) ? Number((transcript as { turn?: unknown }).turn ?? 0) || 0 : 0;

/**
 * A step whose last attempt was paused, cut or failed after a saved turn goes on from there, on the same row: started over, it would do
 * what those turns did a second time. Only the retry of a person starts a failed step over. Returns that row, parked, or null.
 * `approvals`: a step can go on after its own approval (EXACT_ACTION_APPROVAL, RUN_TOOL_LOOP, RUN_SINGLE_OWNER). Without that, one that
 * asked for an approval in its last turn is no such row.
 */
export async function parkedAttempt(input: {
  tenantId: string; runId: string; stepIndex: number; handoff: HandoffLeg | null; approvals: boolean;
}): Promise<string | null> {
  const { tenantId, runId, stepIndex, handoff } = input;
  const row = await prisma.runStep.findFirst({
    where: {
      runId, stepIndex, ...ownRunStep(tenantId),
      ...(handoff?.leftStepId ? { id: { not: handoff.leftStepId } } : {}),
      // A minute of room: the two times come from two machines.
      ...(handoff?.claimedAt ? { createdAt: { gte: new Date(handoff.claimedAt.getTime() - 60_000) } } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, status: true, output: true, transcript: true, completedAt: true, createdAt: true },
  });
  if (!row || (row.status !== "PENDING" && row.status !== "FAILED")) return null;
  const parked = row.status === "PENDING" ? readApprovalPauseMarker(row.output) : null;
  if (parked) return input.approvals || parked.approvalIds.length === 0 ? row.id : null;
  if (turnsOf(row.transcript) < 1) return null;
  const approvalIds = [...new Set([...(readResumeClaim(row.output)?.approvalIds ?? []), ...askedInLastTurn(readCheckpointMessages(row.transcript))])];
  if (!input.approvals && approvalIds.length > 0) return null;
  if (row.status === "FAILED" && await prisma.activityLog.count({
    where: { tenantId, resource: "run", resourceId: runId, action: "run.retry", createdAt: { gt: row.completedAt ?? row.createdAt } },
  })) return null;
  const { count } = await ownedWrite(runId, (db) => db.runStep.updateMany({
    where: { id: row.id, status: row.status, completedAt: row.completedAt, ...ownRunStep(tenantId) },
    data: {
      status: "PENDING", startedAt: null, completedAt: null, error: null,
      output: buildApprovalPauseMarker(approvalIds) as unknown as Prisma.InputJsonValue,
    },
  }));
  return count === 1 ? row.id : null;
}
