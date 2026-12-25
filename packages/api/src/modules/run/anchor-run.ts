// Server-created approval anchor runs are never executable: `pr16_` paired
// step reviews (#705) and `pex_` execution-grant anchors (MOB-04 c). A `pca_`
// run holds one action an agent asked for on its owner's computer (BIL-02): only
// that computer carries it out, never a worker. Resume,
// retry, redelivery and step gates refuse them; stop and expiry still apply.
import type { Prisma } from "@prisma/client";

export const executionAnchorPrefix = "pex_";
export const proposalPrefix = "pca_";
/** KOD-07: holds a plan or spec from the CLI while the phone reads and signs it. Nothing ever runs from it. */
export const draftAnchorPrefix = "pdr_";
export const questionAnchor = (runId: string) => runId.startsWith(executionAnchorPrefix) || runId.startsWith(draftAnchorPrefix);
export const nonExecutableRun = (runId: string) => runId.startsWith("pr16_") || questionAnchor(runId) ||
  runId.startsWith(proposalPrefix);

/** `trigger` of the run that holds the ask of an outside program (OTO-02, external/outside-ask.ts). It has no steps and only a person's yes ends it. */
export const OUTSIDE_TRIGGER = "outside";

const noneOf = (...prefixes: string[]) => ({ NOT: prefixes.map(startsWith => ({ id: { startsWith } })) });
/** A question to the phone and a draft being read there are approvals of their own; their anchors are no run a person started, so lists and
 *  counts leave them out. It fills the `NOT` of a filter: beside a further `NOT`, put it into an `AND`. */
export const notAnchorRun = noneOf(executionAnchorPrefix, draftAnchorPrefix);
/** Runs a person or a schedule started: no anchor, not one action on a computer (BIL-02) and no ask of an outside program (OTO-02) either. */
export const ordinaryRuns = { NOT: [...noneOf(executionAnchorPrefix, draftAnchorPrefix, proposalPrefix).NOT, { trigger: OUTSIDE_TRIGGER }] };

/**
 * Closes this pipeline's `pex_` anchors whose deadline passed. Nobody can sign for
 * one any more: the computer that asked went away before its question ended. Without
 * this it would hold the pipeline's scheduled ticks. Returns how many were closed.
 */
export async function closeLapsedAnchors(tx: Prisma.TransactionClient, { tenantId, pipelineId }: { tenantId: string; pipelineId: string }): Promise<number> {
  const { grantClockIn } = await import("../approval/grant-clock");
  const now = await grantClockIn(tx);
  const { count } = await tx.run.updateMany({
    where: { id: { startsWith: executionAnchorPrefix }, tenantId, pipelineId, status: "WAITING_APPROVAL", completedAt: null,
      deadline: { lte: now } },
    data: { status: "CANCELLED", state: "CANCELLED", completedAt: now },
  });
  return count;
}

/** A run as its readers get it. The input of a computer action names the owner's computer and window: only who asked stays. */
export function publicRun<T extends { id: string; input: unknown }>(run: T): T {
  if (!run.id?.startsWith(proposalPrefix)) return run;
  const { parentRunId, parentStepId } = (run.input as { computerAction?: Record<string, unknown> } | null)?.computerAction ?? {};
  return { ...run, input: { computerAction: { parentRunId, parentStepId } } };
}
