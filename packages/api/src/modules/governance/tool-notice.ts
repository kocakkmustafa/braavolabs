import { tenantTx } from "../../lib/db";
import { currentOwners, toolScope } from "../../lib/run-loop-store";
import { notifyUser } from "../../services/push";

// Claim before I/O. Push has no provider idempotency key, so never retry
// an ambiguous send. It goes to those who owned the company at the pause and
// still do; a stale owner is never replaced by a tenant broadcast.
const stillOwners = (stored: string | null, now: string[]) => (stored ?? "").split(",").filter((id) => now.includes(id));

export async function deliverToolNotice(tenantId: string, runId: string) {
  return toolScope(tenantId, async () => {
    const owner = await tenantTx(async (tx) => {
      const row = await tx.runToolCompletion.findFirst({
        where: {
          tenantId,
          runId,
          reason: "repeated_tool",
          claimed: false,
          resumed: false,
          run: { status: "PAUSED", pipeline: { company: { tenantId, status: "ACTIVE" } } },
        },
        include: { run: { select: { pipeline: { select: { companyId: true } } } } },
      });
      if (!row || row.companyId !== row.run.pipeline.companyId) return;
      const claim = await tx.runToolCompletion.updateMany({
        where: {
          tenantId,
          runId,
          eventId: row.eventId,
          claimed: false,
          resumed: false,
        },
        data: { claimed: true },
      });
      if (claim.count === 1) return row;
    });
    if (!owner?.owner) return;
    // Keep the run, company binding and membership stable through dispatch.
    // Claim was committed separately so an ambiguous timeout cannot resend.
    await tenantTx(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM runs r JOIN pipelines p ON p.id=r.pipeline_id
      JOIN companies c ON c.id=p.company_id WHERE r.id=${runId}
      AND r.status='PAUSED' AND c.tenant_id=${tenantId} AND c.id=${owner.companyId}
      AND c.status='ACTIVE' FOR SHARE OF r,p,c`;
      if (!rows.length) return;
      const people = stillOwners(owner.owner, await currentOwners(tx, tenantId, owner.companyId));
      if (!(await tx.runToolCompletion.findFirst({ where: { tenantId, runId, eventId: owner.eventId, resumed: false } }))) return;
      const sent = await Promise.allSettled(people.map((id) => notifyUser(id, "risk", {
        title: "Run paused",
        body: "A tool was called repeatedly. Review the run before resuming.",
        data: { kind: "run", id: runId },
      })));
      for (const one of sent) if (one.status === "rejected") throw one.reason;
    });
  });
}
