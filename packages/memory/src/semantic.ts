import type { CreateMemoryInput } from "@ai-company-os/core";
import type { MemoryDb, TenantScoped } from "./db";
import { storeMemory, recallMemory } from "./store-common";

/**
 * Semantic Memory — stores general knowledge and learned patterns.
 * "What do we know about audience X?" / "What content style works best?"
 *
 * Tenant-scoped (BRA-198): `tenantId` is mandatory; the company must belong to
 * it. Optional trailing `db` = caller's tenantTx client (see ./db MemoryDb).
 */

export async function storeSemanticMemory(
  input: TenantScoped<CreateMemoryInput>,
  db?: MemoryDb,
): Promise<string> {
  return storeMemory("storeSemanticMemory", "SEMANTIC", input, db);
}

export async function recallSemanticMemory(
  tenantId: string,
  companyId: string,
  query: string,
  limit = 5,
  db?: MemoryDb,
): Promise<Array<{ id: string; content: string; confidence: number; status: string }>> {
  const items = await recallMemory(
    "recallSemanticMemory",
    "SEMANTIC",
    tenantId,
    companyId,
    query,
    limit,
    [{ status: "desc" }, { confidence: "desc" }],
    db,
  );

  return items.map((i) => ({
    id: i.id,
    content: i.content,
    confidence: i.confidence,
    status: i.status,
  }));
}
