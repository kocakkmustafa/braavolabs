import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;
export type ClosedApproval = { type: string; metadata: unknown };

/**
 * EKP-08 w: closes what a run still has open when an ordered review ends it or starts its step over: the undecided
 * approvals (like /stop) and an open handoff. `only: "handoff"` leaves every other approval alone.
 * LOCK ORDER: approvals first, the run row after them, as on every decision path. Call it before the run is locked, and
 * `endQuestions` (approval/open-gate.ts) with the result after the commit.
 */
export async function closeOpenWork(tx: Tx, tenantId: string, runId: string, closedBy: string, only?: "handoff"): Promise<ClosedApproval[]> {
  const open = await tx.approval.findMany({
    where: { tenantId, runId, status: "PENDING", ...(only ? { type: "HANDOFF" as const } : {}) },
    select: { id: true, type: true, metadata: true }, orderBy: { id: "asc" } });
  const closed: ClosedApproval[] = [];
  for (const { id, type, metadata } of open) {
    // decidedBy stays NULL: it is a foreign key to a person, and no person decided this.
    const { count } = await tx.approval.updateMany({ where: { id, tenantId, runId, status: "PENDING" }, data: { status: "REJECTED", decidedAt: new Date() } });
    if (count !== 1) continue;
    closed.push({ type, metadata });
    await tx.activityLog.create({ data: { tenantId, actor: "system", action: "approval.closed_by_review", resource: "approval", resourceId: id,
      details: { runId, closedBy } } });
  }
  const { count } = await tx.handoffLedger.updateMany({ where: { tenantId, runId, status: "OPEN" }, data: { status: "CANCELLED", completedAt: new Date() } });
  if (count > 0) await tx.activityLog.create({ data: { tenantId, actor: "system", action: "run.handoff_cancelled", resource: "run", resourceId: runId,
    details: { reason: closedBy } } });
  return closed;
}
