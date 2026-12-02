import type { CreateMemoryInput } from "@ai-company-os/core";
import type { MemoryDb, TenantScoped } from "./db";
import { storeMemory, recallMemory } from "./store-common";

/**
 * Episodic Memory — stores specific events and experiences from runs.
 * "What happened during run X?" / "How did the last campaign perform?"
 *
 * Tenant-scoped (BRA-198): `tenantId` is mandatory; the company must belong to
 * it. Optional trailing `db` = caller's tenantTx client (see ./db MemoryDb).
 */

export async function storeEpisodicMemory(
  input: TenantScoped<CreateMemoryInput>,
  db?: MemoryDb,
): Promise<string> {
  return storeMemory("storeEpisodicMemory", "EPISODIC", input, db);
}

export async function recallEpisodicMemory(
  tenantId: string,
  companyId: string,
  query: string,
  limit = 5,
  db?: MemoryDb,
): Promise<Array<{ id: string; content: string; confidence: number; source?: string; createdAt: Date }>> {
  // Text-based recall — semantic search via searchMemory for vector-based
  const items = await recallMemory(
    "recallEpisodicMemory",
    "EPISODIC",
    tenantId,
    companyId,
    query,
    limit,
    [{ confidence: "desc" }, { createdAt: "desc" }],
    db,
  );

  return items.map((i) => ({
    id: i.id,
    content: i.content,
    confidence: i.confidence,
    source: i.source ?? undefined,
    createdAt: i.createdAt,
  }));
}
