import { Prisma } from "@prisma/client";
import { prisma, assertTenantId, type MemoryDb } from "./db";
import { logger } from "./logger";

const EMBEDDING_DIM = 1536;

/**
 * Generate a vector embedding for text.
 *
 * 1. If VOYAGE_API_KEY is set → Voyage AI (production quality)
 * 2. Fallback → deterministic hash embedding (dev/testing)
 */
export async function generateEmbedding(text: string): Promise<number[]> {
  if (process.env.VOYAGE_API_KEY) {
    return voyageEmbed(text);
  }
  return hashEmbed(text);
}

async function voyageEmbed(text: string): Promise<number[]> {
  const res = await fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.VOYAGE_API_KEY}`,
    },
    body: JSON.stringify({ input: [text], model: "voyage-3" }),
  });
  if (!res.ok) throw new Error(`Voyage API error: ${res.status}`);
  const data = (await res.json()) as { data: Array<{ embedding: number[] }> };
  return data.data[0].embedding;
}

function hashEmbed(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIM);
  const words = text.toLowerCase().split(/\s+/);
  for (let w = 0; w < words.length; w++) {
    const word = words[w];
    for (let c = 0; c < word.length; c++) {
      const code = word.charCodeAt(c);
      const seed = code * 31 + c * 17 + w * 7;
      vec[Math.abs(seed) % EMBEDDING_DIM] += 1.0 / (1 + w * 0.1);
      vec[Math.abs(seed * 37 + 13) % EMBEDDING_DIM] -= 0.5 / (1 + w * 0.1);
    }
  }
  let mag = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) mag += vec[i] * vec[i];
  mag = Math.sqrt(mag);
  if (mag > 0) for (let i = 0; i < EMBEDDING_DIM; i++) vec[i] /= mag;
  return Array.from(vec);
}

/**
 * Store embedding in memory_embeddings via raw SQL (pgvector).
 *
 * Tenant-scoped: the row is inserted with INSERT ... SELECT from memory_items
 * joined to companies and filtered by `c.tenant_id = tenantId`, so an item that
 * belongs to another tenant inserts/updates nothing and the call throws.
 */
export async function storeEmbedding(
  tenantId: string,
  memoryItemId: string,
  embedding: number[],
  db: MemoryDb = prisma,
): Promise<void> {
  assertTenantId("storeEmbedding", tenantId);
  const vecStr = `[${embedding.join(",")}]`;
  const affected = await db.$executeRaw(
    Prisma.sql`INSERT INTO memory_embeddings (id, memory_item_id, embedding, created_at)
     SELECT gen_random_uuid(), mi.id, ${vecStr}::vector, NOW()
     FROM memory_items mi
     JOIN companies c ON c.id = mi.company_id
     WHERE mi.id = ${memoryItemId} AND c.tenant_id = ${tenantId}
     ON CONFLICT (memory_item_id)
     DO UPDATE SET embedding = ${vecStr}::vector`,
  );
  if (affected === 0) {
    throw new Error(`Memory item ${memoryItemId} not found for tenant`);
  }
  logger.debug({ tenantId, memoryItemId }, "Embedding stored");
}

/**
 * Generate + store embedding for a memory item (tenant-verified).
 */
export async function embedMemoryItem(
  tenantId: string,
  memoryItemId: string,
  db: MemoryDb = prisma,
): Promise<void> {
  assertTenantId("embedMemoryItem", tenantId);
  const item = await db.memoryItem.findFirst({
    where: { id: memoryItemId, company: { tenantId } },
  });
  if (!item) throw new Error(`Memory item ${memoryItemId} not found`);
  const embedding = await generateEmbedding(item.content);
  await storeEmbedding(tenantId, memoryItemId, embedding, db);
}
