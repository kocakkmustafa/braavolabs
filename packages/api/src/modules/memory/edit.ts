import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { lockMember } from "./access";

const version = "memory-edit.v1";
const base = z.strictObject({
  version: z.literal(version), companyId: z.string().min(1).max(200), confirmed: z.literal(true),
});
const input = z.discriminatedUnion("action", [
  base.extend({
    action: z.literal("PROPOSE"),
    updatedAt: z.string().datetime({ precision: 3 }),
    content: z.string().max(8000).refine(text => !!text.trim() && !text.includes("\0")),
  }),
  base.extend({ action: z.literal("UNDO"), candidateId: z.string().min(1).max(200) }),
]);

// Never edit approved content in place. A proposal has no inherited evidence,
// graph, embedding or confidence. Withdrawal cannot undo a later decision.
export async function editMemory(actor: { tenantId: string; userId: string }, id: string, body: unknown) {
  if (process.env.MEMORY_SAVED_EDIT !== "true") throw new AppError(404, "Edit unavailable");
  const request = input.parse(body);
  const { tenantId, userId } = actor;
  const { companyId } = request;
  return tenantTx(async tx => {
    const role = await lockMember(tx, actor, companyId);
    if (role !== "OWNER" || !await tx.user.findFirst({
      where: { id: userId, tenantId, role: { in: ["ADMIN", "OWNER"] } }, select: { id: true },
    })) throw new AppError(404, "Edit unavailable");

    let candidateId: string;
    if (request.action === "PROPOSE") {
      // Serialize every proposal on its approved parent. The pending read must
      // be a separate statement after this lock to observe the previous winner.
      const [parent] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM memory_items WHERE id = ${id} AND company_id = ${companyId}
          AND status = 'APPROVED' FOR UPDATE`;
      if (!parent) throw new AppError(404, "Edit unavailable");
      const original = await tx.memoryItem.findFirstOrThrow({
        where: { id, companyId, status: "APPROVED" },
        select: { content: true, type: true, updatedAt: true },
      });
      if (original.updatedAt.toISOString() !== request.updatedAt || original.content === request.content) {
        throw new AppError(409, "Review the saved version");
      }
      const pending = await tx.memoryItem.findFirst({
        where: { companyId, editParentId: id, status: "CANDIDATE" },
        select: { id: true, editProposerId: true },
      });
      if (pending) {
        // Only supersede an orphan, never an active owner's proposal. The
        // company lock serializes membership changes with this transaction.
        const proposerId = pending.editProposerId;
        if (!proposerId || await tx.companyMember.findFirst({
          where: {
            tenantId, companyId, userId: proposerId, role: "OWNER",
            user: { tenantId, role: { in: ["OWNER", "ADMIN"] } },
          },
          select: { id: true },
        })) throw new AppError(409, "Edit already pending");
        const orphan = await tx.memoryItem.updateMany({
          where: { id: pending.id, companyId, editParentId: id, editProposerId: proposerId, status: "CANDIDATE" },
          data: { status: "DEPRECATED" },
        });
        if (orphan.count !== 1) throw new AppError(409, "Review the saved version");
        await tx.activityLog.create({ data: {
          tenantId, actor: userId, resource: "memory", resourceId: id,
          action: "memory.edit.orphaned", details: { version, companyId, candidateId: pending.id },
        } });
      }
      const proposal = await tx.memoryItem.create({
        data: {
          companyId, type: original.type, content: request.content,
          editParentId: id, editParentAt: original.updatedAt, editProposerId: userId,
        },
        select: { id: true },
      });
      candidateId = proposal.id;
    } else {
      candidateId = request.candidateId;
      const withdrawn = await tx.memoryItem.updateMany({
        where: { id: candidateId, companyId, editParentId: id, editProposerId: userId, status: "CANDIDATE" },
        data: { status: "DEPRECATED" },
      });
      if (withdrawn.count !== 1) throw new AppError(409, "Edit unavailable");
    }
    await tx.activityLog.create({ data: {
      tenantId, actor: userId, resource: "memory", resourceId: id,
      action: request.action === "PROPOSE" ? "memory.edit.proposed" : "memory.edit.withdrawn",
      details: { version, companyId, candidateId },
    } });
    return { version, id, candidateId, status: request.action === "PROPOSE" ? "CANDIDATE" : "DEPRECATED" };
  }, { isolationLevel: "ReadCommitted" });
}
