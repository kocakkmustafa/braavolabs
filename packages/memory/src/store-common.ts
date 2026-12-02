import type { CreateMemoryInput } from "@ai-company-os/core";
import type { Prisma } from "@prisma/client";
import { prisma, assertTenantId, type MemoryDb, type TenantScoped } from "./db";
import { embedMemoryItem } from "./embedding";
import { logger } from "./logger";

type StoreKind = "EPISODIC" | "SEMANTIC" | "PROCEDURAL";

/**
 * Shared tenant-scoped create for the three memory kinds.
 *
 * 1. The target company must belong to `tenantId` (company.findFirst on
 *    { id, tenantId }) — otherwise nothing is written and the call throws.
 * 2. The item is created as CANDIDATE (rule #5: never write APPROVED directly).
 * 3. Embedding:
 *    - no `db` supplied → fire-and-forget on the package's own client (legacy).
 *    - `db` supplied (caller's transaction) → NOT embedded here: the package
 *      never touches a caller transaction after returning, and an embedding run
 *      before the caller commits could not see the new row. The caller embeds
 *      after commit via `embedMemoryItem(tenantId, id, db?)`.
 */
export async function storeMemory(
  fn: string,
  kind: StoreKind,
  input: TenantScoped<CreateMemoryInput>,
  db?: MemoryDb,
): Promise<string> {
  assertTenantId(fn, input.tenantId);
  const client = db ?? prisma;

  const company = await client.company.findFirst({
    where: { id: input.companyId, tenantId: input.tenantId },
    select: { id: true },
  });
  if (!company) throw new Error(`${fn}: company not found for tenant`);

  const item = await client.memoryItem.create({
    data: {
      companyId: company.id,
      type: kind,
      status: "CANDIDATE", // CRITICAL: always starts as CANDIDATE
      content: input.content,
      metadata: (input.metadata ?? {}) as any,
      source: input.source,
      confidence: input.confidence ?? 0.5,
    },
  });

  if (!db) {
    embedMemoryItem(input.tenantId, item.id).catch((err) =>
      logger.error(
        { memoryId: item.id, error: err.message },
        `Failed to embed ${kind.toLowerCase()} memory`,
      ),
    );
  }

  logger.info(
    { memoryId: item.id, tenantId: input.tenantId, companyId: input.companyId },
    `${kind.toLowerCase()} memory stored`,
  );
  return item.id;
}

/**
 * Shared tenant-scoped recall: company-scoped text match AND company.tenantId.
 * The use-count bump is tenant-filtered too.
 */
export async function recallMemory(
  fn: string,
  kind: StoreKind,
  tenantId: string,
  companyId: string,
  query: string,
  limit: number,
  orderBy: Prisma.MemoryItemOrderByWithRelationInput[],
  db?: MemoryDb,
) {
  assertTenantId(fn, tenantId);
  const client = db ?? prisma;

  const items = await client.memoryItem.findMany({
    where: {
      companyId,
      company: { tenantId },
      type: kind,
      status: { in: ["CANDIDATE", "APPROVED"] },
      content: { contains: query, mode: "insensitive" },
    },
    orderBy,
    take: limit,
  });

  if (items.length > 0) {
    await client.memoryItem.updateMany({
      where: { id: { in: items.map((i) => i.id) }, company: { tenantId } },
      data: { useCount: { increment: 1 }, lastUsedAt: new Date() },
    });
  }
  return items;
}
