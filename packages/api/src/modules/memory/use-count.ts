import type { Prisma } from "@prisma/client";

type Used = { id: string; companyId: string; updatedAt: Date };

/**
 * A use is no change of the item: `updatedAt` stays, because an open edit and the list of saved items go by it
 * (edit.ts, consent.ts). An item that was changed since it was read is not counted. In id order, so that two steps
 * that read the same items wait for each other instead of blocking each other.
 */
export async function markUsed(tx: Prisma.TransactionClient, tenantId: string, items: Used[]) {
  const lastUsedAt = new Date();
  for (const { id, companyId, updatedAt } of [...items].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    await tx.memoryItem.updateMany({
      where: { id, companyId, company: { tenantId }, updatedAt },
      data: { useCount: { increment: 1 }, lastUsedAt, updatedAt },
    });
  }
}
