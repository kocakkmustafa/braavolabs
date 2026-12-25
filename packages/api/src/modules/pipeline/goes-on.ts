import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { approvalIdFromPauseError } from "../agent/approval-pause";
import { ownRunStep } from "../run/own-run-step";
import { askedInLastTurn, ownedWrite } from "../run/run-owner";
import { buildApprovalPauseMarker, isFreshResumeClaim, readApprovalPauseMarker, readCheckpointMessages, readResumeClaim } from "./approval-resume";

/** The handoff this step goes on under: the row it left is not a leg of it. */
export interface HandoffLeg { leftStepId: string | null; claimedAt: Date | null }

export type LastAttempt =
  /** Nothing to go on from: the step starts at its prompt, or at the checkpoint of its handoff. */
  | { kind: "none" }
  /** This row is parked and goes on from its saved turns. */
  | { kind: "parked"; rowId: string }
  /** Another worker has the step. */
  | { kind: "lost" }
  /** The step failed in this round of the run and nobody started the run again since: it stays failed. */
  | { kind: "failed"; rowId: string; reason: string };

/** The messages themselves say whether a turn is in them: a leg can begin with the turns of an earlier one and a counter of zero. */
const hasTurn = (transcript: unknown): boolean => readCheckpointMessages(transcript)?.some((m) => m.role === "assistant") ?? false;

/** Same queue job (the id before the `#attempt`): its earlier delivery made the claim. */
const sameJob = (a: string | undefined, b: string | undefined) => !!a && !!b && a.replace(/#[^#]*$/, "") === b.replace(/#[^#]*$/, "");

/** A saved call that waits for a person. Without a switch that continues approvals the model has to be told that it did not run. */
export function asksInTurns(messages: ReturnType<typeof readCheckpointMessages>): boolean {
  return (messages ?? []).some((m) => {
    if (m.role !== "tool") return false;
    try {
      const { error } = JSON.parse(String(m.content)) as { error?: unknown };
      return typeof error === "string" && approvalIdFromPauseError(error) !== null;
    } catch { return false; }
  });
}

/** A step that starts over beside an attempt nobody will finish: what a person wrote and that attempt used is shown to the new one as well. */
const hearAgain = (tenantId: string, runId: string, since: Date) => prisma.steeringMessage.updateMany({
  where: { runId, run: ownRunStep(tenantId).run, consumedAt: { gte: since } }, data: { consumedAt: null },
});

/**
 * What the last attempt of a step means for the next one. Started over, a step would do a second time what its saved turns did, so
 *  - an attempt that was paused or cut after a saved turn goes on from there, on the same row;
 *  - an attempt that failed stays failed, and with it the run: only a person who starts the run again starts it over.
 * `claims`: a step can go on after its own approval (EXACT_ACTION_APPROVAL, RUN_TOOL_LOOP, RUN_SINGLE_OWNER), and the claim of the row
 * itself decides about one that is RUNNING. Without that, a step that asked for an approval in its last turn starts over, as before.
 */
export async function lastAttempt(input: {
  tenantId: string; runId: string; stepIndex: number; handoff: HandoffLeg | null; claims: boolean; workerId?: string;
}): Promise<LastAttempt> {
  const { tenantId, runId, stepIndex, handoff, claims } = input;
  const own = { runId, stepIndex, ...ownRunStep(tenantId) };
  const left = handoff?.leftStepId
    ? await prisma.runStep.findFirst({ where: { id: handoff.leftStepId, ...own }, select: { id: true, createdAt: true } }) : null;
  const row = await prisma.runStep.findFirst({
    where: {
      ...own,
      // A leg of this handoff is newer than the row it left. Without that row only the time of the handoff is known; a minute of room,
      // because the two times come from two machines.
      ...(left ? { id: { not: left.id }, createdAt: { gte: left.createdAt } }
        : handoff?.claimedAt ? { createdAt: { gte: new Date(handoff.claimedAt.getTime() - 60_000) } } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, status: true, reasoning: true, output: true, transcript: true, startedAt: true, completedAt: true, createdAt: true },
  });
  if (!row) return { kind: "none" };

  if (row.status === "FAILED") {
    const [again, handedOver] = await Promise.all([
      prisma.activityLog.count({
        where: { tenantId, resource: "run", resourceId: runId, action: "run.retry", createdAt: { gt: row.completedAt ?? row.createdAt } },
      }),
      // A person went on with another model after it failed, and that model can not be used any more.
      prisma.handoffLedger.count({ where: { tenantId, runId, runStepId: row.id, claimedAt: { not: null } } }),
    ]);
    if (again > 0 || (handedOver > 0 && !hasTurn(row.transcript))) return { kind: "none" };
    return { kind: "failed", rowId: row.id, reason: row.reasoning || "The step failed." };
  }

  const messages = readCheckpointMessages(row.transcript);
  let approvalIds: string[];
  if (row.status === "RUNNING") {
    // Two jobs of one run: the claim on the row says whose it is. An attempt that never was parked carries none and is not told apart.
    const claim = readResumeClaim(row.output);
    if (!claim && row.startedAt) await hearAgain(tenantId, runId, row.startedAt);
    if (!claim || (claims && !handoff)) return { kind: "none" };
    if (!sameJob(claim.by, input.workerId)) return isFreshResumeClaim(row.output) ? { kind: "lost" } : { kind: "none" };
    approvalIds = claim.approvalIds ?? [];
  } else if (row.status === "PENDING") {
    const parked = readApprovalPauseMarker(row.output);
    if (parked) return claims || parked.approvalIds.length === 0 ? { kind: "parked", rowId: row.id } : { kind: "none" };
    approvalIds = readResumeClaim(row.output)?.approvalIds ?? [];
  } else return { kind: "none" };

  if (!hasTurn(row.transcript)) return { kind: "none" };
  approvalIds = [...new Set([...approvalIds, ...askedInLastTurn(messages)])];
  if (!claims && approvalIds.length > 0) return { kind: "none" };
  const { count } = await ownedWrite(runId, (db) => db.runStep.updateMany({
    where: { id: row.id, status: row.status, startedAt: row.startedAt, ...ownRunStep(tenantId) },
    data: {
      status: "PENDING", startedAt: null, completedAt: null, error: null,
      output: buildApprovalPauseMarker(approvalIds) as unknown as Prisma.InputJsonValue,
    },
  }));
  return count === 1 ? { kind: "parked", rowId: row.id } : { kind: "lost" };
}
