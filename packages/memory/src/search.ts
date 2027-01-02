import type { MemorySearchInput, MemorySearchResult } from "@ai-company-os/core";
import { Prisma } from "@prisma/client";
import { assertTenantId, type MemoryDb, type TenantScoped } from "./db";
import { generateEmbedding, assertUsableEmbedding } from "./embedding";
import { sharedWithRole } from "./role-share";
import { logger } from "./logger";

// Whitelists to prevent injection via enum-like fields
const ALLOWED_TYPES = new Set(["EPISODIC", "SEMANTIC", "PROCEDURAL"]);
const ALLOWED_STATUSES = new Set(["CANDIDATE", "APPROVED", "DEPRECATED"]);

/**
 * Semantic memory search using pgvector cosine similarity.
 *
 * Security: All user-supplied values are bound as parameters via Prisma.sql
 * tagged template. Enum-like inputs (type, status) are validated against
 * whitelists to ensure ::vector/::text casts never receive attacker strings.
 *
 * 1. Generate embedding for query text
 * 2. Validate & bind filters (tenant-isolated: companies.tenant_id = tenantId
 *    via a memory_items -> companies join, plus companyId)
 * 3. Run cosine similarity search via parameterized raw SQL
 * 4. Return ranked results with similarity scores
 */
export async function searchMemory(
  input: TenantScoped<MemorySearchInput> & { queryEmbedding?: number[]; apiKey?: string },
  db: MemoryDb,
): Promise<MemorySearchResult[]> {
  const { tenantId, companyId, query, type, status, limit = 10, minConfidence = 0, agentRole } = input;

  assertTenantId("searchMemory", tenantId);
  if (!companyId || typeof companyId !== "string") {
    throw new Error("searchMemory: companyId is required");
  }
  if (type && !ALLOWED_TYPES.has(type)) {
    throw new Error(`searchMemory: invalid type "${type}"`);
  }
  if (status && !ALLOWED_STATUSES.has(status)) {
    throw new Error(`searchMemory: invalid status "${status}"`);
  }
  const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 100);
  const safeConfidence = Math.max(0, Math.min(1, minConfidence));

  // Query embedding: callers that run this inside a transaction (the API) compute
  // it BEFORE opening the tx and pass it in, so the provider network call never
  // holds a pooled connection (BRA-202). Without one, generate it here with the
  // searching person's own key.
  const queryEmbedding = input.queryEmbedding ?? (await generateEmbedding(query, input.apiKey));
  assertUsableEmbedding(queryEmbedding, "searchMemory queryEmbedding");
  const vecStr = `[${queryEmbedding.join(",")}]`;

  // Build parameterized filter conditions (no string interpolation)
  const conditions: Prisma.Sql[] = [
    Prisma.sql`c.tenant_id = ${tenantId}`,
    Prisma.sql`mi.company_id = ${companyId}`,
  ];
  if (type) conditions.push(Prisma.sql`mi.type::text = ${type}`);
  if (status) conditions.push(Prisma.sql`mi.status::text = ${status}`);
  if (safeConfidence > 0) conditions.push(Prisma.sql`mi.confidence >= ${safeConfidence}`);
  // The same rule as sharedWithRole.
  if (agentRole !== undefined) conditions.push(Prisma.sql`(NOT mi.role_limited OR ${agentRole} = ANY(mi.agent_roles))`);

  const whereClause = Prisma.join(conditions, " AND ");

  // pgvector cosine similarity search — fully parameterized
  // 1 - (embedding <=> query) gives cosine similarity (0 to 1)
  // Ordered by the similarity and not by the bare distance: an HNSW index would serve the bare distance, and it looks at the
  // nearest 40 vectors of ALL companies before the filters apply, so a company could get fewer results than it has. This
  // way every vector of the one company is compared.
  const results = await db.$queryRaw<
    Array<{
      id: string;
      content: string;
      type: string;
      status: string;
      confidence: number;
      metadata: any;
      similarity: number;
    }>
  >(Prisma.sql`
    SELECT
      mi.id,
      mi.content,
      mi.type,
      mi.status,
      mi.confidence,
      mi.metadata,
      1 - (me.embedding_v2 <=> ${vecStr}::vector) AS similarity
    FROM memory_items mi
    JOIN companies c ON c.id = mi.company_id
    JOIN memory_embeddings me ON me.memory_item_id = mi.id
    WHERE ${whereClause} AND me.embedding_v2 IS NOT NULL
    ORDER BY similarity DESC
    LIMIT ${safeLimit}
  `);

  logger.debug(
    { tenantId, companyId, query: query.slice(0, 50), results: results.length },
    "Memory search completed",
  );

  return results.map((r) => ({
    id: r.id,
    content: r.content,
    type: r.type as MemorySearchResult["type"],
    status: r.status as MemorySearchResult["status"],
    confidence: r.confidence,
    similarity: r.similarity,
    metadata: r.metadata ?? {},
  }));
}

/**
 * Text-based fallback search (when embeddings are not available).
 */
export async function searchMemoryText(
  input: TenantScoped<MemorySearchInput>,
  db: MemoryDb,
): Promise<MemorySearchResult[]> {
  const { tenantId, companyId, query, type, status, limit = 10, minConfidence = 0, agentRole } = input;

  assertTenantId("searchMemoryText", tenantId);
  const safeConfidence = Math.max(0, Math.min(1, minConfidence));

  const memories = await db.memoryItem.findMany({
    where: {
      companyId,
      company: { tenantId },
      ...(type && { type }),
      ...(status && { status }),
      ...(safeConfidence > 0 && { confidence: { gte: safeConfidence } }),
      ...(agentRole !== undefined && { AND: sharedWithRole(agentRole) }),
      // Prisma uses ILIKE for contains on Postgres. Treat the caller's
      // text literally, including the escape character in paths.
      content: { contains: query.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" },
    },
    orderBy: [{ status: "desc" }, { confidence: "desc" }, { useCount: "desc" }],
    take: limit,
  });

  return memories.map((m) => ({
    id: m.id,
    content: m.content,
    type: m.type as MemorySearchResult["type"],
    status: m.status as MemorySearchResult["status"],
    confidence: m.confidence,
    similarity: 0, // not available for text search
    metadata: (m.metadata as Record<string, unknown>) ?? {},
  }));
}
