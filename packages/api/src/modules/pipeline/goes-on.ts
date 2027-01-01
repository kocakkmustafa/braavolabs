import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { approvalIdFromPauseError } from "../agent/approval-pause";
import { steerText, timesInTurns } from "../agent/steer-text";
import { ownRunStep } from "../run/own-run-step";
import { askedInLastTurn, ownedWrite } from "../run/run-owner";
import { readEarlierModels } from "./earlier-models";
import { buildApprovalPauseMarker, isFreshResumeClaim, readApprovalPauseMarker, readCheckpointMessages, readResumeClaim } from "./approval-resume";

/** The handoff this step goes on under: the row it left is not a leg of it. */
export interface HandoffLeg { leftStepId: string | null; claimedAt: Date | null }

export type LastAttempt =
  /** Nothing to go on from: the step starts at its prompt, or at the checkpoint of its handoff. `left`: the turns nobody goes on with. */
  | { kind: "none"; left?: unknown }
  /**
   * Another worker finished it after this one had read which steps are done. `alone`: that may have been a rerun of an attempt that had
   * ended, which does not go on with the run, so this worker does.
   */
  | { kind: "completed"; rowId: string; output: unknown; costUsd: number; alone: boolean }
  /** This row is parked and goes on from its saved turns. */
  | { kind: "parked"; rowId: string }
  /** Another worker has the step. */
  | { kind: "lost" }
  /** The step failed in this round of the run and nobody started the run again since: it stays failed. */
  | { kind: "failed"; rowId: string; reason: string };

/** The messages themselves say whether a turn is in them: a leg can begin with the turns of an earlier one and a counter of zero. The
 * answer of an earlier model of the step is none of its messages, but a turn that was paid for. */
const hasTurn = (transcript: unknown): boolean =>
  (readCheckpointMessages(transcript)?.some((m) => m.role === "assistant") ?? false) || readEarlierModels(transcript) !== null;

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

/** A step starts over: what a person wrote and stands in the turns that are left behind is open again, so that the new attempt is shown it. `kept`: the turns it starts with. */
export async function hearAgain(tenantId: string, runId: string, left: unknown, kept: { role: string; content: unknown }[] = []): Promise<void> {
  const messages = readCheckpointMessages(left);
  if (!messages) return;
  const own = { runId, run: ownRunStep(tenantId).run };
  const used = await prisma.steeringMessage.findMany({
    where: { ...own, consumedAt: { not: null } }, select: { id: true, kind: true, content: true, targetAgentId: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  // The same words can have been written twice, for two steps: as many are opened as stand in these turns, the newest first.
  const open = new Map<string, number>();
  const ids = used.filter((m) => {
    const text = steerText(m);
    const times = open.get(text) ?? timesInTurns(messages, m) - timesInTurns(kept, m);
    open.set(text, times - 1);
    return times > 0;
  }).map((m) => m.id);
  if (ids.length > 0) await prisma.steeringMessage.updateMany({ where: { ...own, id: { in: ids } }, data: { consumedAt: null } });
}

/**
 * What the last attempt of a step means for the next one. Started over, a step would do a second time what its saved turns did, so
 *  - an attempt that was paused or cut after a saved turn goes on from there, on the same row;
 *  - an attempt that failed stays failed, and with it the run: only a person who starts the run again starts it over.
 * `claims`: a step can go on after its own approval (EXACT_ACTION_APPROVAL, RUN_TOOL_LOOP, RUN_SINGLE_OWNER), and the claim of the row
 * itself decides about one that is RUNNING. Without that, a step that asked for an approval in its last turn starts over, as before.
 */
export async function lastAttempt(input: {
  tenantId: string; runId: string; stepIndex: number; handoff: HandoffLeg | null; claims: boolean; workerId?: string;
  /** The queue gives this job out again: its first worker is gone. */
  redelivered?: boolean;
}): Promise<LastAttempt> {
  const { tenantId, runId, stepIndex, handoff, claims, redelivered } = input;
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
    select: { id: true, status: true, reasoning: true, output: true, transcript: true, costUsd: true, startedAt: true, completedAt: true, createdAt: true },
  });
  if (!row) return { kind: "none" };
  if (row.status === "COMPLETED") {
    const ended = await prisma.runStep.count({ where: { ...own, id: { notIn: [row.id, ...(left ? [left.id] : [])] }, status: { not: "COMPLETED" } } });
    return { kind: "completed", rowId: row.id, output: row.output, costUsd: Number(row.costUsd ?? 0), alone: ended > 0 };
  }
  const over: LastAttempt = { kind: "none", left: row.transcript };

  if (row.status === "FAILED") {
    const [again, handedOver] = await Promise.all([
      prisma.activityLog.count({
        where: { tenantId, resource: "run", resourceId: runId, action: "run.retry", createdAt: { gt: row.completedAt ?? row.createdAt } },
      }),
      // A person went on with another model after it failed, and that model can not be used any more.
      prisma.handoffLedger.count({ where: { tenantId, runId, runStepId: row.id, claimedAt: { not: null } } }),
    ]);
    if (again > 0 || (handedOver > 0 && !hasTurn(row.transcript))) return over;
    return { kind: "failed", rowId: row.id, reason: row.reasoning || "The step failed." };
  }

  const messages = readCheckpointMessages(row.transcript);
  let approvalIds: string[];
  if (row.status === "RUNNING") {
    // Two jobs of one run: the claim on the row says whose it is. An attempt that never was parked carries none and is not told apart.
    const claim = readResumeClaim(row.output);
    // Beside a worker that may still be at it, the messages stay with that one.
    const beside: LastAttempt = redelivered ? over : { kind: "none" };
    if (!claim || (claims && !handoff)) return beside;
    if (!sameJob(claim.by, input.workerId)) return isFreshResumeClaim(row.output) ? { kind: "lost" } : beside;
    approvalIds = claim.approvalIds ?? [];
  } else if (row.status === "PENDING") {
    const parked = readApprovalPauseMarker(row.output);
    if (parked) return claims || parked.approvalIds.length === 0 ? { kind: "parked", rowId: row.id } : over;
    approvalIds = readResumeClaim(row.output)?.approvalIds ?? [];
  } else return { kind: "none" };

  if (!hasTurn(row.transcript)) return { kind: "none" };
  approvalIds = [...new Set([...approvalIds, ...askedInLastTurn(messages)])];
  if (!claims && approvalIds.length > 0) return over;
  const { count } = await ownedWrite(runId, (db) => db.runStep.updateMany({
    where: { id: row.id, status: row.status, startedAt: row.startedAt, ...ownRunStep(tenantId) },
    data: {
      status: "PENDING", startedAt: null, completedAt: null, error: null,
      output: buildApprovalPauseMarker(approvalIds) as unknown as Prisma.InputJsonValue,
    },
  }));
  return count === 1 ? { kind: "parked", rowId: row.id } : { kind: "lost" };
}
