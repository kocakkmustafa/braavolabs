import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { grantClock } from "../approval/grant-clock";
import { closeLapsedAnchors, executionAnchorPrefix } from "./anchor-run";

const sweepPage = 200;
/**
 * Every few minutes, with the PENDING sweeper, for every tenant: an owner who never asks again and a
 * pipeline without a schedule have nothing else that closes their anchors. Not behind a switch: what
 * was left when the phone grants went off is closed too, and without them there is no such run.
 * `only`: some tenants, for a test beside others in one database.
 */
export async function sweepLapsedAnchors(only: { tenantId?: { in: string[] } } = {}): Promise<number> {
  const before = await grantClock();
  let closed = 0;
  let after = executionAnchorPrefix;
  for (;;) {
    const runs = await prisma.run.findMany({ where: { ...only, id: { startsWith: executionAnchorPrefix, gt: after }, status: "WAITING_APPROVAL",
      completedAt: null, deadline: { lte: before } },
    select: { id: true, pipelineId: true, tenantId: true }, orderBy: { id: "asc" }, take: sweepPage });
    const seen = new Set<string>();
    for (const { id, pipelineId, tenantId } of runs) {
      if (!tenantId || seen.has(pipelineId)) continue; // one update closes all of a pipeline
      seen.add(pipelineId);
      try {
        closed += await runWithTenant(tenantId, () => tenantTx(tx => closeLapsedAnchors(tx, { tenantId, pipelineId })));
      } catch (err) {
        logger.error({ runId: id, err: (err as Error)?.name }, "Closing a lapsed approval anchor failed");
      }
    }
    if (runs.length < sweepPage) return closed;
    after = runs[runs.length - 1].id;
  }
}
