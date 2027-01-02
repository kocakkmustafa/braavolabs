import { Prisma } from "@prisma/client";
import { assertTenantId, type MemoryDb } from "./db";
import { logger } from "./logger";

/** Width of `memory_embeddings.embedding_v2` (`vector(1024)`: migration 20261230010000_memory_embedding_v2, schema.prisma) and of voyage-3. */
export const EMBEDDING_DIM = 1024;

/**
 * An embedding whose length differs from the column (BRA-222), for example after a change of
 * the model alone. pgvector would reject the write/compare with a bare dimension error that the
 * fire-and-forget caller used to log without context. This names the cause and carries a code.
 */
export class EmbeddingDimensionError extends Error {
  readonly code = "EMBEDDING_DIM_MISMATCH";
  constructor(
    readonly actual: number,
    readonly source: string,
  ) {
    super(
      `Embedding dimension mismatch (${source}): got ${actual}, expected ${EMBEDDING_DIM} ` +
        `(memory_embeddings.embedding_v2 is vector(${EMBEDDING_DIM})). The embedding model/provider output does ` +
        "not fit the column; fix the model or the column, do not pad or truncate.",
    );
    this.name = "EmbeddingDimensionError";
  }
}

/** Throws EmbeddingDimensionError unless `embedding` has exactly EMBEDDING_DIM numbers. */
export function assertEmbeddingDim(embedding: readonly number[], source: string): void {
  if (embedding.length !== EMBEDDING_DIM) throw new EmbeddingDimensionError(embedding.length, source);
}

class EmbeddingProviderError extends Error {
  constructor(
    readonly code: "EMBEDDING_INVALID_RESPONSE" | "EMBEDDING_PROVIDER_ERROR" | "EMBEDDING_TIMEOUT",
    message: string,
  ) {
    super(message);
    this.name = "EmbeddingProviderError";
  }
}

/** pgvector stores single-precision coordinates. Cosine distance also requires a nonzero vector. */
export function assertUsableEmbedding(value: unknown, source: string): asserts value is number[] {
  const invalid = () => new EmbeddingProviderError("EMBEDDING_INVALID_RESPONSE", `Invalid embedding from ${source}`);
  if (!Array.isArray(value) || !value.length) throw invalid();
  assertEmbeddingDim(value, source);
  // pgvector accumulates the squared norm in float32. A coordinate can
  // be representable even when its square or the sum would be zero or infinite.
  let normSquared = 0;
  for (const coordinate of value) {
    if (!Number.isFinite(coordinate)) throw invalid();
    const rounded = Math.fround(coordinate);
    if (!Number.isFinite(rounded) || (coordinate !== 0 && rounded === 0)) throw invalid();
    normSquared = Math.fround(normSquared + Math.fround(rounded * rounded));
  }
  if (!Number.isFinite(normSquared) || normSquared === 0) throw invalid();
}

/**
 * The person has no embedding key of their own, so there are no vectors for them (BRA-222). Without
 * a key the old fallback produced a meaningless hash vector that looked like a real result; callers
 * get this explicit, code-carrying error and treat it as "disabled" (text search + flag, write
 * skipped) instead of a silent wrong answer.
 */
export class MemorySearchDisabledError extends Error {
  readonly code = "MEMORY_SEARCH_DISABLED";
  constructor() {
    super(
      "Memory search by meaning is disabled: the person has no embedding provider key of their own. " +
        "The deterministic hash embedding is only available in test mode or with " +
        "MEMORY_ALLOW_HASH_EMBEDDING=1.",
    );
    this.name = "MemorySearchDisabledError";
  }
}

/** The hash embedding is a dev/test stand-in: test mode or an explicit opt-in flag only. */
function hashEmbeddingAllowed(): boolean {
  return process.env.NODE_ENV === "test" || process.env.MEMORY_ALLOW_HASH_EMBEDDING === "1";
}

/** True when an embedding can be produced (the person's key given, or hash stand-in allowed). */
export function isMemorySearchEnabled(apiKey?: string): boolean {
  return Boolean(apiKey) || hashEmbeddingAllowed();
}

/**
 * Generate a vector embedding for text.
 *
 * The key is always the caller's argument: the key of the person whose text this is. No key of the
 * server is read here or anywhere else in this package.
 *
 * 1. `apiKey` given → Voyage AI (production quality)
 * 2. Test mode or MEMORY_ALLOW_HASH_EMBEDDING=1 → deterministic hash embedding (dev/testing)
 * 3. Otherwise → throws MemorySearchDisabledError (code MEMORY_SEARCH_DISABLED)
 */
export async function generateEmbedding(text: string, apiKey?: string): Promise<number[]> {
  if (apiKey) {
    return voyageEmbed(text, apiKey);
  }
  if (hashEmbeddingAllowed()) {
    return hashEmbed(text);
  }
  throw new MemorySearchDisabledError();
}

/** Default per-request budget for the embedding provider call (BRA-202). */
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 10_000;

/** Provider timeout: VOYAGE_TIMEOUT_MS if it is a sane positive number, else the default. */
function embeddingTimeoutMs(): number {
  const raw = Number(process.env.VOYAGE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 100 && raw <= 120_000 ? raw : DEFAULT_EMBEDDING_TIMEOUT_MS;
}

async function voyageEmbed(text: string, apiKey: string): Promise<number[]> {
  const timeoutMs = embeddingTimeoutMs();
  let body: unknown;
  try {
    const res = await fetch("https://api.voyageai.com/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ input: [text], model: "voyage-3" }),
      // A stalled provider must not hold the caller (and any pool connection it
      // holds) forever: abort after the budget and fail with a clear error.
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new EmbeddingProviderError("EMBEDDING_PROVIDER_ERROR", `Voyage API error: ${res.status}`);
    body = await res.json();
  } catch (err) {
    if (err instanceof EmbeddingProviderError) throw err;
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new EmbeddingProviderError("EMBEDDING_TIMEOUT", `Voyage API timeout after ${timeoutMs}ms`);
    }
    // Do not propagate provider response text or a SyntaxError that the API
    // would attribute to the incoming HTTP request.
    if (err instanceof SyntaxError) {
      throw new EmbeddingProviderError("EMBEDDING_INVALID_RESPONSE", "Invalid JSON from embedding provider");
    }
    throw new EmbeddingProviderError("EMBEDDING_PROVIDER_ERROR", "Embedding provider request failed");
  }
  const data = (body as { data?: unknown } | null)?.data;
  const embedding: unknown = Array.isArray(data) && data.length === 1 ? data[0]?.embedding : undefined;
  assertUsableEmbedding(embedding, "voyage-3");
  return embedding;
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
  db: MemoryDb,
): Promise<void> {
  assertTenantId("storeEmbedding", tenantId);
  assertUsableEmbedding(embedding, "storeEmbedding");
  const vecStr = `[${embedding.join(",")}]`;
  const affected = await db.$executeRaw(
    Prisma.sql`INSERT INTO memory_embeddings (id, memory_item_id, embedding_v2, created_at)
     SELECT gen_random_uuid(), mi.id, ${vecStr}::vector, NOW()
     FROM memory_items mi
     JOIN companies c ON c.id = mi.company_id
     WHERE mi.id = ${memoryItemId} AND c.tenant_id = ${tenantId}
     ON CONFLICT (memory_item_id)
     DO UPDATE SET embedding_v2 = ${vecStr}::vector`,
  );
  if (affected === 0) {
    throw new Error(`Memory item ${memoryItemId} not found for tenant`);
  }
  logger.debug({ tenantId, memoryItemId }, "Embedding stored");
}

/** Runs `fn` in a short, tenant-bound transaction (the API passes its `tenantTx`). */
export type TenantTxRunner = <T>(fn: (tx: MemoryDb) => Promise<T>) => Promise<T>;

/**
 * Embed a memory item WITHOUT holding a transaction (pool connection) across the
 * provider network call (BRA-202):
 *   1. short tx: read the item's content (tenant-verified);
 *   2. NO tx: generate the embedding (Voyage fetch, bounded by a timeout);
 *   3. short tx: store it (tenant-verified INSERT…SELECT).
 * Throws if the item does not belong to the tenant. `apiKey` is the key of the person the item belongs to.
 */
export async function embedMemoryItemOutsideTx(
  tenantId: string,
  memoryItemId: string,
  runInTx: TenantTxRunner,
  apiKey?: string,
): Promise<void> {
  assertTenantId("embedMemoryItemOutsideTx", tenantId);
  if (!isMemorySearchEnabled(apiKey)) throw new MemorySearchDisabledError();
  const content = await runInTx(async (tx) => {
    const item = await tx.memoryItem.findFirst({
      where: { id: memoryItemId, company: { tenantId } },
      select: { content: true },
    });
    return item ? item.content : null;
  });
  if (content === null) throw new Error(`Memory item ${memoryItemId} not found`);
  const embedding = await generateEmbedding(content, apiKey);
  await runInTx((tx) => storeEmbedding(tenantId, memoryItemId, embedding, tx));
}

/**
 * Generate + store embedding for a memory item (tenant-verified).
 *
 * NOTE: with a transaction `db` this holds the transaction across the provider
 * call; API paths use `embedMemoryItemOutsideTx` instead.
 */
export async function embedMemoryItem(
  tenantId: string,
  memoryItemId: string,
  db: MemoryDb,
  apiKey?: string,
): Promise<void> {
  assertTenantId("embedMemoryItem", tenantId);
  const item = await db.memoryItem.findFirst({
    where: { id: memoryItemId, company: { tenantId } },
  });
  if (!item) throw new Error(`Memory item ${memoryItemId} not found`);
  const embedding = await generateEmbedding(item.content, apiKey);
  await storeEmbedding(tenantId, memoryItemId, embedding, db);
}
