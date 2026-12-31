import type { Prisma } from "@prisma/client";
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
  base.extend({
    action: z.literal("RESTORE"),
    updatedAt: z.string().datetime({ precision: 3 }),
    previousId: z.string().min(1).max(200),
    previousUpdatedAt: z.string().datetime({ precision: 3 }),
  }),
  base.extend({ action: z.literal("UNDO"), candidateId: z.string().min(1).max(200) }),
]);

type Actor = { tenantId: string; userId: string };
type Tx = Prisma.TransactionClient;

export async function requireEditor(tx: Tx, actor: Actor, companyId: string) {
  const { userId, tenantId } = actor;
  const role = await lockMember(tx, actor, companyId);
  if (role !== "OWNER" || !await tx.user.findFirst({
    where: { id: userId, tenantId, role: { in: ["ADMIN", "OWNER"] } }, select: { id: true },
  })) throw new AppError(404, "Edit unavailable");
}

/**
 * Locks what a correction, an approval and a change of roles all write: the corrections that wait, then their entry. An approval
 * (consent.ts) locks its correction first, so everybody does; the other way round two of them could wait for each other.
 * Rows are read after this, in a statement of their own, to see what the one before has done.
 */
export async function lockEntry(tx: Tx, companyId: string, id: string) {
  await tx.$queryRaw`SELECT id FROM memory_items WHERE edit_parent_id = ${id} AND company_id = ${companyId}
    AND status = 'CANDIDATE' ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM memory_items WHERE id = ${id} AND company_id = ${companyId} FOR UPDATE`;
}

function requireRecovery() {
  if (process.env.MEMORY_SAVED_EDIT !== "true" || process.env.MEMORY_EDIT_RECOVERY !== "true") {
    throw new AppError(404, "Edit unavailable");
  }
}

const scope = z.strictObject({ companyId: base.shape.companyId });

export async function pendingEdits(actor: Actor, query: unknown) {
  requireRecovery();
  const { companyId, cursor } = scope.extend({ cursor: z.string().min(1).max(200).optional() }).parse(query);
  return tenantTx(async tx => {
    await requireEditor(tx, actor, companyId);
    const rows = await tx.memoryItem.findMany({
      where: {
        companyId, editProposerId: actor.userId, editParentId: { not: null }, status: "CANDIDATE",
        ...(cursor && { id: { gt: cursor } }),
      },
      select: { id: true, editParentId: true },
      orderBy: { id: "asc" }, take: 51,
    });
    return {
      version,
      items: rows.slice(0, 50).map(row => ({ id: row.editParentId, candidateId: row.id, status: "CANDIDATE" })),
      nextCursor: rows.length > 50 ? rows[49].id : null,
    };
  });
}

// Only follow the server-owned pointer of this actor's active replacement.
// A caller-supplied id, metadata or source is never used to locate old text.
async function history(tx: Tx, userId: string, companyId: string, id: string) {
  const current = await tx.memoryItem.findFirst({
    where: { id, companyId, editProposerId: userId, status: "APPROVED", promotedAt: { not: null } },
    select: { editParentId: true, updatedAt: true, type: true },
  });
  if (!current?.editParentId) throw new AppError(404, "Edit unavailable");
  const previous = await tx.memoryItem.findFirst({
    where: { id: current.editParentId, companyId, type: current.type, status: "DEPRECATED" },
    select: { id: true, updatedAt: true, content: true },
  });
  if (!previous) throw new AppError(404, "Edit unavailable");
  return { version, id, updatedAt: current.updatedAt, previous };
}

export async function previousEdit(actor: Actor, id: string, query: unknown) {
  requireRecovery();
  const { companyId } = scope.parse(query);
  return tenantTx(async tx => {
    await requireEditor(tx, actor, companyId);
    return history(tx, actor.userId, companyId, id);
  }, { isolationLevel: "RepeatableRead" });
}

// Never edit approved content in place. A proposal has no inherited evidence,
// graph, embedding or confidence. Withdrawal cannot undo a later decision.
export async function editMemory(actor: Actor, id: string, body: unknown) {
  if (process.env.MEMORY_SAVED_EDIT !== "true") throw new AppError(404, "Edit unavailable");
  const request = input.parse(body);
  const { tenantId, userId } = actor;
  const { companyId } = request;
  return tenantTx(async tx => {
    await requireEditor(tx, actor, companyId);
    if (request.action === "RESTORE") requireRecovery();

    let candidateId: string;
    if (request.action !== "UNDO") {
      // Serialize every proposal on its approved parent. The pending read must
      // be a separate statement after this lock to observe the previous winner.
      await lockEntry(tx, companyId, id);
      const original = await tx.memoryItem.findFirst({
        where: { id, companyId, status: "APPROVED" },
        select: { content: true, type: true, updatedAt: true, roleLimited: true, agentRoles: true },
      });
      if (!original) throw new AppError(404, "Edit unavailable");
      let content: string;
      if (request.action === "RESTORE") {
        const { previous } = await history(tx, userId, companyId, id);
        if (previous.id !== request.previousId || previous.updatedAt.toISOString() !== request.previousUpdatedAt) {
          throw new AppError(409, "Review the previous version");
        }
        content = previous.content;
      } else {
        content = request.content;
      }
      if (original.updatedAt.toISOString() !== request.updatedAt || original.content === content) {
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
        })) throw new AppError(409, "Edit already pending", undefined, "MEMORY_EDIT_PENDING");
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
          companyId, type: original.type, content,
          // A correction is read by the roles that read the entry; memory/role-limit.ts keeps the two alike while it waits.
          roleLimited: original.roleLimited, agentRoles: original.agentRoles,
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
      action: {
        PROPOSE: "memory.edit.proposed", UNDO: "memory.edit.withdrawn", RESTORE: "memory.edit.restore_requested",
      }[request.action],
      details: { version, companyId, candidateId },
    } });
    return { version, id, candidateId, status: request.action === "UNDO" ? "DEPRECATED" : "CANDIDATE" };
  }, { isolationLevel: "ReadCommitted" });
}
