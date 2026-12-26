/**
 * OTO-02 (APPROVALS_WAIT): a run that waits for a person without an end must not stop its schedule for good, and a schedule must not
 * pile up cards nobody answers. So the schedule passes a waiting run by ONCE: one more scheduled run starts, the ticks after it are
 * skipped as before until the waiting run is decided. Two runs that wait always hold the schedule.
 *
 * Read twice by a tick, the second time under the schedule's lock. Used only while the switch is on.
 */
import type { Prisma } from "@prisma/client";
import type { prisma } from "../../lib/db";
import { draftAnchorPrefix, executionAnchorPrefix } from "../run/anchor-run";

type Db = Prisma.TransactionClient | typeof prisma;

/** The waiting run that holds this pipeline's schedule, or null when the next run may start. A database error is thrown. */
export async function heldByWaiting(db: Db, at: { tenantId: string; pipelineId: string }): Promise<{ id: string } | null> {
  const scope = { tenantId: at.tenantId, pipelineId: at.pipelineId };
  const [oldest, second] = await db.run.findMany({
    where: { ...scope, status: "WAITING_APPROVAL", NOT: { id: { startsWith: draftAnchorPrefix } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 2, select: { id: true, createdAt: true },
  });
  if (!oldest) return null;
  // A question open on a phone has minutes, not days: it holds the tick as before.
  if (second || oldest.id.startsWith(executionAnchorPrefix)) return { id: oldest.id };
  const passed = await db.run.findFirst({
    where: { ...scope, trigger: "scheduled", createdAt: { gte: oldest.createdAt }, NOT: { id: oldest.id } }, select: { id: true },
  });
  return passed ? { id: oldest.id } : null;
}
