import { Prisma } from "@prisma/client";
import { assertTenantId } from "./db";
import { logger } from "./logger";
import { generateEmbedding, isMemorySearchEnabled, storeEmbedding, type TenantTxRunner } from "./embedding";
import { addEdge } from "./graph";

/**
 * Memory Consolidation Engine
 *
 * Daily batch job that:
 * 1. Leaves approval to human review (BRA-526)
 * 2. Deprecates stale/unused memories
 * 3. Detects similar memories and creates graph edges
 * 4. Checks cross-company patterns for holding brain promotion
 *
 * CRITICAL RULES:
 * - Memory lifecycle: CANDIDATE → APPROVED → DEPRECATED
 * - Never directly write APPROVED — must go through CANDIDATE first
 * - Holding brain promotion requires 2+ companies showing same pattern
 * - Single-example generalization is FORBIDDEN
 *
 * Tenant scope (BRA-221): every query carries the tenant itself (`company: { tenantId }`)
 * and not only a companyId taken from an earlier query, and every database step runs
 * through `runInTx`. The API passes its `tenantTx` so each step runs on the connection
 * with `app.tenant_id` bound (RLS); the runner is REQUIRED (the package has no client of its own). The embedding provider (network) is never
 * called inside a transaction (BRA-202): reads/writes are separate short transactions.
 */

export interface ConsolidationResult {
  /** Compatibility field. Automated consolidation cannot grant consent. */
  promoted: number;
  deprecated: number;
  edgesCreated: number;
  holdingBrainCandidates: number;
  embeddingsGenerated: number;
}

/** The person who started the consolidation: only their own memories get a vector, with their own key. */
export interface EmbedAs {
  userId: string;
  /** The person's own embedding key for one company, or undefined. Called outside any transaction. */
  keyFor(companyId: string): Promise<string | undefined>;
}

/**
 * Run full consolidation for a tenant. Without `embedAs` no vector is made.
 */
export async function runConsolidation(
  tenantId: string,
  runInTx: TenantTxRunner,
  embedAs?: EmbedAs,
): Promise<ConsolidationResult> {
  // An undefined/empty tenantId would turn `where: { tenantId }` into "no filter" in Prisma
  // (every tenant's companies); refuse it here like every other entry point.
  assertTenantId("runConsolidation", tenantId);
  logger.info({ tenantId }, "Starting memory consolidation");

  const result: ConsolidationResult = {
    promoted: 0,
    deprecated: 0,
    edgesCreated: 0,
    holdingBrainCandidates: 0,
    embeddingsGenerated: 0,
  };

  // Get all companies for this tenant
  const companies = await runInTx((tx) =>
    tx.company.findMany({
      where: { tenantId },
      select: { id: true },
    }),
  );

  for (const company of companies) {
    const companyResult = await consolidateCompany(tenantId, company.id, runInTx, embedAs);
    result.deprecated += companyResult.deprecated;
    result.edgesCreated += companyResult.edgesCreated;
    result.embeddingsGenerated += companyResult.embeddingsGenerated;
  }

  // Cross-company holding brain check
  if (companies.length >= 2) {
    result.holdingBrainCandidates = await checkHoldingBrainPromotion(
      tenantId,
      companies.map((c) => c.id),
      runInTx,
    );
  }

  logger.info({ tenantId, result }, "Memory consolidation complete");
  return result;
}

/**
 * Consolidate memories for a single company.
 */
async function consolidateCompany(
  tenantId: string,
  companyId: string,
  runInTx: TenantTxRunner,
  embedAs: EmbedAs | undefined,
): Promise<{
  deprecated: number;
  edgesCreated: number;
  embeddingsGenerated: number;
}> {
  let edgesCreated = 0;
  let embeddingsGenerated = 0;

  const ninetyDaysAgo = new Date();
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  // Age, confidence and usage cannot substitute for human consent (SOH-06).
  const deprecated = await runInTx(async (tx) => {
    // Deprecate stale memories: APPROVED memories not used in 90 days
    const staleResult = await tx.memoryItem.updateMany({
      where: {
        companyId,
        company: { tenantId },
        status: "APPROVED",
        OR: [
          { lastUsedAt: { lt: ninetyDaysAgo } },
          { lastUsedAt: null, createdAt: { lt: ninetyDaysAgo } },
        ],
      },
      data: { status: "DEPRECATED" },
    });

    // Deprecate low-confidence candidates older than 30 days with 0 uses
    const abandonedResult = await tx.memoryItem.updateMany({
      where: {
        companyId,
        company: { tenantId },
        status: "CANDIDATE",
        confidence: { lt: 0.4 },
        useCount: 0,
        createdAt: { lt: thirtyDaysAgo },
      },
      data: { status: "DEPRECATED" },
    });

    return staleResult.count + abandonedResult.count;
  });

  // ── 3. Generate missing embeddings ─────────────────────
  // Only what this person saved or corrected themselves, so their key never pays for, or sends, another
  // member's text. What counts is who wrote exactly this text, by the record of the save or the correction: bringing
  // back an earlier version copies its text and makes nobody its author. A memory whose author is not on record
  // stays without a vector; text search finds it.
  // The person's texts are collected once, as digests, and IS TRUE keeps both lookups hash tables: compared row by row
  // the time would grow with the square of the company's memories.
  // Raw SQL: a row may exist with only the retired column filled, and Prisma cannot filter on a vector column.
  const apiKey = embedAs && (await embedAs.keyFor(companyId));
  const withoutEmbeddings = !embedAs || !isMemorySearchEnabled(apiKey) ? [] : await runInTx((tx) =>
    tx.$queryRaw<Array<{ id: string; content: string }>>(Prisma.sql`
      WITH wrote AS MATERIALIZED (
        SELECT CASE a.action WHEN 'memory.create' THEN a.resource_id ELSE a.details->>'candidateId' END AS id
        FROM activity_log a
        WHERE a.tenant_id = ${tenantId} AND a.actor = ${embedAs.userId}
          AND a.resource = 'memory' AND a.action IN ('memory.create', 'memory.edit.proposed')
      ), own AS MATERIALIZED (
        SELECT sha256(convert_to(o.content, 'UTF8')) AS digest FROM memory_items o
        WHERE o.company_id = ${companyId} AND (o.id IN (SELECT id FROM wrote)) IS TRUE
      )
      SELECT mi.id, mi.content
      FROM memory_items mi
      JOIN companies c ON c.id = mi.company_id
      LEFT JOIN memory_embeddings me ON me.memory_item_id = mi.id
      WHERE c.tenant_id = ${tenantId} AND mi.company_id = ${companyId}
        AND mi.status::text IN ('CANDIDATE', 'APPROVED') AND me.embedding_v2 IS NULL
        AND (sha256(convert_to(mi.content, 'UTF8')) IN (SELECT digest FROM own)) IS TRUE
      LIMIT 50`), // batch limit
  );

  for (const item of withoutEmbeddings) {
    try {
      // Provider call with NO transaction open; the store is its own short transaction
      // (tenant re-verified by storeEmbedding's INSERT ... SELECT).
      const embedding = await generateEmbedding(item.content, apiKey);
      await runInTx((tx) => storeEmbedding(tenantId, item.id, embedding, tx));
      embeddingsGenerated++;
    } catch (err) {
      logger.error(
        { memoryId: item.id, error: (err as Error).message },
        "Failed to generate embedding during consolidation",
      );
    }
  }

  // ── 4. Detect similar memories and create edges ────────
  // Find pairs of APPROVED memories that might be related
  const approved = await runInTx((tx) =>
    tx.memoryItem.findMany({
      where: { companyId, company: { tenantId }, status: "APPROVED" },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: { id: true, type: true, content: true },
    }),
  );

  // Simple content overlap detection (full vector similarity in production)
  for (let i = 0; i < approved.length; i++) {
    for (let j = i + 1; j < approved.length; j++) {
      const overlap = contentOverlap(approved[i].content, approved[j].content);
      if (overlap > 0.5) {
        // Check if they're the same type → "supports", different type → "derives_from"
        const relation =
          approved[i].type === approved[j].type ? "supports" : "derives_from";
        try {
          // One short transaction per edge: a failed statement must not poison the rest
          // (a Postgres transaction is aborted by its first error).
          await runInTx((tx) =>
            addEdge(
              {
                tenantId,
                fromId: approved[i].id,
                toId: approved[j].id,
                relation,
                weight: overlap,
              },
              tx,
            ),
          );
          edgesCreated++;
        } catch {
          // Edge might already exist — ignore
        }
      }
    }
  }

  return { deprecated, edgesCreated, embeddingsGenerated };
}

/**
 * Check for cross-company patterns eligible for holding brain promotion.
 *
 * CRITICAL: Requires 2+ DIFFERENT companies showing the same pattern.
 * Single-example generalization is FORBIDDEN.
 */
async function checkHoldingBrainPromotion(
  tenantId: string,
  companyIds: string[],
  runInTx: TenantTxRunner,
): Promise<number> {
  let candidates = 0;

  // Get approved procedural memories from all companies
  const proceduralMemories = await runInTx((tx) =>
    tx.memoryItem.findMany({
      where: {
        companyId: { in: companyIds },
        company: { tenantId },
        type: "PROCEDURAL",
        status: "APPROVED",
        confidence: { gte: 0.8 },
      },
      select: { id: true, content: true, companyId: true, metadata: true },
    }),
  );

  // Group by content similarity — find patterns that appear in 2+ companies
  const patterns = new Map<string, Set<string>>(); // pattern key → set of companyIds

  for (const mem of proceduralMemories) {
    // Create a rough content key (first 100 chars normalized)
    const key = mem.content.toLowerCase().trim().slice(0, 100).replace(/\s+/g, " ");
    if (!patterns.has(key)) patterns.set(key, new Set());
    patterns.get(key)!.add(mem.companyId);
  }

  for (const [_key, companies] of patterns) {
    if (companies.size >= 2) {
      // This pattern appears in 2+ companies → holding brain candidate
      candidates++;
      logger.info(
        { tenantId, companiesCount: companies.size },
        "Holding brain promotion candidate found",
      );
      // In production: create a "holding brain" memory item or flag for review
    }
  }

  return candidates;
}

/**
 * Simple word-overlap similarity (Jaccard-like).
 */
function contentOverlap(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\s+/).filter((w) => w.length > 3));
  const wordsB = new Set(b.toLowerCase().split(/\s+/).filter((w) => w.length > 3));

  if (wordsA.size === 0 || wordsB.size === 0) return 0;

  let intersection = 0;
  for (const word of wordsA) {
    if (wordsB.has(word)) intersection++;
  }

  return intersection / Math.max(wordsA.size, wordsB.size);
}
