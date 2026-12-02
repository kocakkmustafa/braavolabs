import type { CreateMemoryInput } from "@ai-company-os/core";
import type { MemoryDb, TenantScoped } from "./db";
import { storeMemory, recallMemory } from "./store-common";

/**
 * Procedural Memory — stores learned procedures and skills.
 * "How do we best create LinkedIn posts for B2B?"
 * "What's the best outreach sequence for SaaS leads?"
 *
 * Tenant-scoped (BRA-198): `tenantId` is mandatory; the company must belong to
 * it. Optional trailing `db` = caller's tenantTx client (see ./db MemoryDb).
 */

export async function storeProceduralMemory(
  input: TenantScoped<CreateMemoryInput>,
  db?: MemoryDb,
): Promise<string> {
  return storeMemory("storeProceduralMemory", "PROCEDURAL", input, db);
}

export async function recallProceduralMemory(
  tenantId: string,
  companyId: string,
  query: string,
  limit = 5,
  db?: MemoryDb,
): Promise<Array<{ id: string; content: string; confidence: number; status: string }>> {
  // Procedural memories: prioritize APPROVED over CANDIDATE
  const items = await recallMemory(
    "recallProceduralMemory",
    "PROCEDURAL",
    tenantId,
    companyId,
    query,
    limit,
    [{ status: "desc" }, { confidence: "desc" }, { useCount: "desc" }],
    db,
  );

  return items.map((i) => ({
    id: i.id,
    content: i.content,
    confidence: i.confidence,
    status: i.status,
  }));
}
