import { Router } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { embedInBackground } from "./embed-background";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { z } from "zod";
import {
  generateEmbedding,
  searchMemory,
  searchMemoryText,
  storeEpisodicMemory,
  storeSemanticMemory,
  storeProceduralMemory,
  addEdge,
  getRelatedMemories,
  runConsolidation,
} from "@ai-company-os/memory";

export const memoryRouter = Router();
memoryRouter.use(authMiddleware);

// Human decisions only. Never register as an agent tool.
memoryRouter.post("/:id/consent", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const { memoryConsent } = await import("./consent");
    res.json(await memoryConsent(req.auth!, req.params.id, req.body));
  } catch (err) { next(err); }
});

// Expensive endpoints (generate embeddings + pgvector search) — per-tenant throttle
const memorySearchLimiter = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:memory:search" });
const memoryConsolidateLimiter = rateLimit({ windowMs: 60_000, maxRequests: 5, keyPrefix: "rl:memory:consolidate" });

// Keep numeric strings for existing callers, but do not coerce null,
// booleans, blank strings or arrays into a valid score or result count.
const decimal = z.string().trim().regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/);
const numeric = z.union([z.number(), decimal.transform(Number)]);
const score = numeric.pipe(z.number().min(0).max(1));
const identifier = z.string().trim().min(1);
// Validate without stripping meaningful whitespace from a query or stored text.
const nonBlank = z.string().refine(value => value.trim().length > 0, "Must not be blank");

const searchSchema = z.object({
  companyId: identifier,
  query: nonBlank,
  type: z.enum(["EPISODIC", "SEMANTIC", "PROCEDURAL"]).optional(),
  status: z.enum(["CANDIDATE", "APPROVED", "DEPRECATED"]).optional(),
  limit: numeric.pipe(z.number().int().min(1).max(50)).default(10),
  minConfidence: score.default(0),
  mode: z.enum(["vector", "text"]).default("vector"),
});

// POST /api/v1/memory/search — semantic memory search (pgvector)
memoryRouter.post("/search", memorySearchLimiter, async (req, res, next) => {
  try {
    const params = searchSchema.parse(req.body);

    const company = await prisma.company.findFirst({
      where: { id: params.companyId, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    // Defence in depth (BRA-198): the package re-filters by tenantId and runs on
    // the tenantTx connection (app.tenant_id bound). The company check above stays.
    const tenantId = req.auth!.tenantId;
    // BRA-202: the query embedding (provider network call) is computed BEFORE the
    // transaction opens, so the call never holds a pooled connection.
    let queryEmbedding: number[] | undefined;
    if (params.mode === "vector") {
      try {
        queryEmbedding = await generateEmbedding(params.query);
      } catch (err) {
        // BRA-222: no embedding key -> an explicit "disabled" answer (empty result + flag), not a
        // meaningless hash-vector ranking. Matched by `code` (the package is mocked in API tests).
        const code = (err as { code?: unknown } | null)?.code;
        if (code === "MEMORY_SEARCH_DISABLED") {
          logger.warn({ tenantId, code: "MEMORY_SEARCH_DISABLED" }, "Memory vector search disabled: no embedding key");
          res.setHeader("X-Memory-Search-Disabled", "true");
          res.json([]);
          return;
        }
        if (code === "EMBEDDING_DIM_MISMATCH") {
          logger.error({ tenantId, code }, "Embedding dimension does not fit the memory index");
          throw new AppError(503, "Vector search is unavailable. Use text search.", undefined, code);
        }
        if (code === "EMBEDDING_TIMEOUT") {
          throw new AppError(504, "The vector search provider timed out.", undefined, code);
        }
        if (code === "EMBEDDING_INVALID_RESPONSE" || code === "EMBEDDING_PROVIDER_ERROR") {
          throw new AppError(502, "The vector search provider failed.", undefined, code);
        }
        throw err;
      }
    }
    const results = await tenantTx((tx) =>
      params.mode === "vector"
        ? searchMemory({ ...params, tenantId, queryEmbedding }, tx)
        : searchMemoryText({ ...params, tenantId }, tx),
    );

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "memory.search",
        resource: "memory",
        details: { query: params.query, mode: params.mode, resultCount: results.length },
      },
    });

    res.json(results);
  } catch (err) { next(err); }
});

// Never pass an absent company id to findFirst: Prisma omits undefined filters.
// Empty optional filters still mean "all", as in the original list endpoint.
const listQuery = z.object({
  companyId: identifier,
  type: searchSchema.shape.type.or(z.literal("")),
  status: searchSchema.shape.status.or(z.literal("")),
});

// GET /api/v1/memory?companyId=xxx — list memories
memoryRouter.get("/", async (req, res, next) => {
  try {
    const { companyId, type, status } = listQuery.parse(req.query);
    const company = await prisma.company.findFirst({
      where: { id: companyId, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const memories = await prisma.memoryItem.findMany({
      where: {
        companyId: company.id,
        ...(type && { type }),
        ...(status && { status }),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    res.json(memories);
  } catch (err) { next(err); }
});

const createSchema = z.object({
  companyId: identifier,
  type: z.enum(["EPISODIC", "SEMANTIC", "PROCEDURAL"]),
  content: nonBlank,
  metadata: z.record(z.string(), z.unknown()).optional(),
  source: z.string().optional(),
  confidence: score.default(0.5),
});

// POST /api/v1/memory — store a new memory
memoryRouter.post("/", async (req, res, next) => {
  try {
    const data = createSchema.parse(req.body);

    const company = await prisma.company.findFirst({
      where: { id: data.companyId, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const storeFn = {
      EPISODIC: storeEpisodicMemory,
      SEMANTIC: storeSemanticMemory,
      PROCEDURAL: storeProceduralMemory,
    }[data.type];

    // Package re-verifies company->tenant and runs on the tenantTx connection.
    // Embedding runs after commit (the package does not embed on a caller tx).
    const tenantId = req.auth!.tenantId;
    const memoryId = await tenantTx((tx) => storeFn({ ...data, tenantId }, tx));
    embedInBackground(tenantId, memoryId);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "memory.create",
        resource: "memory",
        resourceId: memoryId,
        details: { type: data.type },
      },
    });

    res.status(201).json({ memoryId, type: data.type, status: "CANDIDATE" });
  } catch (err) { next(err); }
});

const relatedQuery = z.object({ relation: z.string().optional() });

// GET /api/v1/memory/:id/related — get related memories via graph
memoryRouter.get("/:id/related", async (req, res, next) => {
  try {
    const { relation } = relatedQuery.parse(req.query);
    // Verify the memory item belongs to this tenant
    const memory = await prisma.memoryItem.findUnique({
      where: { id: req.params.id },
      include: { company: { select: { tenantId: true } } },
    });
    if (!memory || memory.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Memory item not found");
    }

    const tenantId = req.auth!.tenantId;
    const related = await tenantTx((tx) =>
      getRelatedMemories(tenantId, req.params.id, relation, "both", tx),
    );
    res.json(related);
  } catch (err) { next(err); }
});

const edgeSchema = z.object({
  fromId: identifier,
  toId: identifier,
  relation: nonBlank,
  weight: score.default(1),
});

// POST /api/v1/memory/edges — add a memory edge
memoryRouter.post("/edges", async (req, res, next) => {
  try {
    const data = edgeSchema.parse(req.body);

    // Verify both memory items belong to this tenant
    const [fromMem, toMem] = await Promise.all([
      prisma.memoryItem.findUnique({ where: { id: data.fromId }, include: { company: { select: { tenantId: true } } } }),
      prisma.memoryItem.findUnique({ where: { id: data.toId }, include: { company: { select: { tenantId: true } } } }),
    ]);
    if (!fromMem || fromMem.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Source memory item not found");
    }
    if (!toMem || toMem.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Target memory item not found");
    }

    const tenantId = req.auth!.tenantId;
    const edgeId = await tenantTx((tx) => addEdge({ ...data, tenantId }, tx));
    res.status(201).json({ edgeId });
  } catch (err) { next(err); }
});

// POST /api/v1/memory/consolidate — trigger consolidation
memoryRouter.post("/consolidate", memoryConsolidateLimiter, async (req, res, next) => {
  try {
    // BRA-221: every database step of the consolidation runs through tenantTx (app.tenant_id
    // bound, short transactions; the embedding provider is called outside any of them).
    const result = await runConsolidation(req.auth!.tenantId, (fn) => tenantTx(fn));

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "memory.consolidate",
        resource: "memory",
        details: result as any,
      },
    });

    res.json(result);
  } catch (err) { next(err); }
});
