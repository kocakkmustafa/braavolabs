// Server-created approval anchor runs are never executable: `pr16_` paired
// step reviews (#705) and `pex_` execution-grant anchors (MOB-04 c). Resume,
// retry, redelivery and step gates refuse them; stop and expiry still apply.
import type { Prisma } from "@prisma/client";

export const executionAnchorPrefix = "pex_";
export const nonExecutableRun = (runId: string) => runId.startsWith("pr16_") || runId.startsWith(executionAnchorPrefix);

/**
 * Closes this pipeline's `pex_` anchors whose deadline passed. Nobody can sign for
 * one any more: the computer that asked went away before its question ended. Without
 * this it would hold the pipeline's scheduled ticks until the hourly approval expiry.
 */
export async function closeLapsedAnchors(tx: Prisma.TransactionClient, { tenantId, pipelineId }: { tenantId: string; pipelineId: string }) {
  const { grantClockIn } = await import("../approval/grant-clock");
  const now = await grantClockIn(tx);
  await tx.run.updateMany({
    where: { id: { startsWith: executionAnchorPrefix }, tenantId, pipelineId, status: "WAITING_APPROVAL", completedAt: null,
      deadline: { lte: now } },
    data: { status: "CANCELLED", state: "CANCELLED", completedAt: now },
  });
}
