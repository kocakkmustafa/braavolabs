import { lockMember, lockConsolidation } from "./access";
import { Router } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { ownMemoryKey } from "../../services/member-provider-key";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { z } from "zod";
import {
  generateEmbedding,
  searchMemory,
  searchMemoryText,
  addEdge,
  getRelatedMemories,
  runConsolidation,
} from "@ai-company-os/memory";

export const memoryRouter = Router();
memoryRouter.use(authMiddleware);
memoryRouter.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

memoryRouter.get("/options", async (req, res, next) => {
  try {
    const { memoryOptions } = await import("./options");
    res.json(await memoryOptions(req.auth!, req.query));
  } catch (err) { next(err); }
});

memoryRouter.get("/candidates/pending", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { pendingCandidates } = await import("./consent");
    res.json(await pendingCandidates(req.auth!, req.query));
  } catch (err) { next(err); }
});

memoryRouter.get("/edits/pending", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { pendingEdits } = await import("./edit");
    res.json(await pendingEdits(req.auth!, req.query));
  } catch (err) { next(err); }
});

memoryRouter.get("/:id/roles", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { roleLimit } = await import("./role-limit");
    res.json(await roleLimit(req.auth!, req.params.id, req.query));
  } catch (err) { next(err); }
});

memoryRouter.post("/:id/roles", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { changeRoleLimit } = await import("./role-limit");
    res.json(await changeRoleLimit(req.auth!, req.params.id, req.body));
  } catch (err) { next(err); }
});

memoryRouter.get("/:id/edit", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { previousEdit } = await import("./edit");
    res.json(await previousEdit(req.auth!, req.params.id, req.query));
  } catch (err) { next(err); }
});

memoryRouter.post("/:id/edit", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { editMemory } = await import("./edit");
    res.json(await editMemory(req.auth!, req.params.id, req.body));
  } catch (err) { next(err); }
});

// Human decisions only. Never register as an agent tool.
memoryRouter.post("/:id/consent", requirePermission("approval:decide"), async (req, res, next) => {
  try {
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
  status: z.literal("APPROVED").optional(),
  limit: numeric.pipe(z.number().int().min(1).max(50)).default(10),
  minConfidence: score.default(0),
  mode: z.enum(["vector", "text", "hybrid"]).default("vector"),
  // SOH-08: only what an agent of this role may read. It narrows the answer and grants nothing.
  agentRole: nonBlank.optional(),
});

// POST /api/v1/memory/search — semantic memory search (pgvector)
memoryRouter.post("/search", memorySearchLimiter, async (req, res, next) => {
  try {
    const params = searchSchema.parse(req.body);

    const company = await prisma.company.findFirst({
      where: {
        id: params.companyId, tenantId: req.auth!.tenantId,
        members: { some: { tenantId: req.auth!.tenantId, userId: req.auth!.userId, role: { in: ["MEMBER", "OWNER"] } } },
      },
      select: { id: true },
    });
    if (!company) throw new AppError(404, "Company not found");

    // Defence in depth (BRA-198): the package re-filters by tenantId and runs on
    // the tenantTx connection (app.tenant_id bound). The company check above stays.
    const tenantId = req.auth!.tenantId;
    // BRA-202: the query embedding (provider network call) is computed BEFORE the
    // transaction opens, so the call never holds a pooled connection.
    let queryEmbedding: number[] | undefined;
    let { mode } = params;
    if (mode !== "text") {
      // The searching person's own key, or none: the server has no key of its own for this.
      const key = await ownMemoryKey(req.auth!, params.companyId);
      try {
        queryEmbedding = await generateEmbedding(params.query, key);
      } catch (err) {
        // BRA-222: no embedding key -> plain text search and a header that says so, not a
        // meaningless hash-vector ranking. Matched by `code` (the package is mocked in API tests).
        const code = (err as { code?: unknown } | null)?.code;
        if (code === "MEMORY_SEARCH_DISABLED") {
          mode = "text";
          res.setHeader("X-Memory-Search-Disabled", "true");
        } else if (code === "EMBEDDING_DIM_MISMATCH") {
          logger.error({ tenantId, code }, "Embedding dimension does not fit the memory index");
          throw new AppError(503, "Vector search is unavailable. Use text search.", undefined, code);
        } else if (code === "EMBEDDING_TIMEOUT") {
          throw new AppError(504, "The vector search provider timed out.", undefined, code);
        } else if (code === "EMBEDDING_INVALID_RESPONSE" || code === "EMBEDDING_PROVIDER_ERROR") {
          throw new AppError(502, "The vector search provider failed.", undefined, code);
        } else throw err;
      }
    }
    const results = await tenantTx(async tx => {
      await lockMember(tx, req.auth!, params.companyId);
      const input = { ...params, tenantId, status: "APPROVED" as const };
      if (mode === "text") return searchMemoryText(input, tx);
      if (mode === "vector") return searchMemory({ ...input, queryEmbedding }, tx);

      // Reciprocal rank fusion over bounded candidate lists. Text results
      // have no cosine score. Keep the vector score when both lists agree.
      const candidates = { ...input, limit: 50 };
      const semantic = await searchMemory({ ...candidates, queryEmbedding }, tx);
      const literal = await searchMemoryText(candidates, tx);
      const ranked = new Map<string, { item: typeof semantic[number]; score: number }>();
      for (const list of [semantic, literal]) {
        list.forEach((item, index) => {
          const entry = ranked.get(item.id) ?? { item, score: 0 };
          entry.score += 1 / (61 + index);
          ranked.set(item.id, entry);
        });
      }
      return [...ranked.values()]
        .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id))
        .slice(0, params.limit).map(entry => entry.item);
    }, mode === "hybrid" ? { isolationLevel: "RepeatableRead" } : undefined);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "memory.search",
        resource: "memory",
        details: { query: params.query, mode, resultCount: results.length },
      },
    });

    res.json(results.map(({ id, type, content, confidence, similarity }) => ({
      id, type, content, confidence, similarity,
    })));
  } catch (err) { next(err); }
});

// Never pass an absent company id to findFirst: Prisma omits undefined filters.
// Empty optional filters still mean "all", as in the original list endpoint.
const listQuery = z.object({
  companyId: identifier,
  type: searchSchema.shape.type.or(z.literal("")),
  status: searchSchema.shape.status.or(z.literal("")),
});

const savedFields = { id: true, type: true, content: true, updatedAt: true } as const;

memoryRouter.get("/", async (req, res, next) => {
  try {
    const { companyId, type } = listQuery.parse(req.query);
    const memories = await tenantTx(async tx => {
      await lockMember(tx, req.auth!, companyId);
      return tx.memoryItem.findMany({
        where: { companyId, status: "APPROVED", ...(type && { type }) },
        select: savedFields,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: 50,
      });
    });
    res.json(memories);
  } catch (err) { next(err); }
});

memoryRouter.get("/:id", async (req, res, next) => {
  try {
    if (process.env.MEMORY_SAVED_READ !== "true") throw new AppError(404, "Memory unavailable");
    const { companyId } = z.strictObject({ companyId: identifier }).parse(req.query);
    const item = await tenantTx(async tx => {
      await lockMember(tx, req.auth!, companyId);
      return tx.memoryItem.findFirst({
        where: { id: req.params.id, companyId, status: "APPROVED" },
        select: savedFields,
      });
    });
    if (!item) throw new AppError(404, "Memory unavailable");
    res.json(item);
  } catch (err) { next(err); }
});

// Only the authenticated human route can grant the next capture. The older
// /:id/consent route remains a separate decision about promotion.
memoryRouter.post("/capture-consent", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { decideCapture } = await import("./capture");
    res.json(await decideCapture(req.auth!, req.body));
  } catch (err) { next(err); }
});

memoryRouter.post("/", async (req, res, next) => {
  try {
    const { manualCapture } = await import("./capture");
    res.status(201).json(await manualCapture(req.auth!, req.body));
  } catch (err) { next(err); }
});

function graphItem(id: string, { tenantId, userId }: { tenantId: string; userId: string }) {
  return prisma.memoryItem.findUnique({
    where: {
      id, status: "APPROVED",
      company: { tenantId, members: { some: { userId, tenantId, role: { in: ["MEMBER", "OWNER"] } } } },
    },
    select: { companyId: true },
  });
}

const relatedQuery = z.object({ relation: z.string().optional() });

// GET /api/v1/memory/:id/related — get related memories via graph
memoryRouter.get("/:id/related", async (req, res, next) => {
  try {
    const { relation } = relatedQuery.parse(req.query);
    const memory = await graphItem(req.params.id, req.auth!);
    if (!memory) throw new AppError(404, "Memory item not found");

    const tenantId = req.auth!.tenantId;
    const related = await tenantTx(async tx => {
      await lockMember(tx, req.auth!, memory.companyId);
      return getRelatedMemories(tenantId, req.params.id, relation, "both", tx, memory.companyId);
    });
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

    const [fromMem, toMem] = await Promise.all([
      graphItem(data.fromId, req.auth!), graphItem(data.toId, req.auth!),
    ]);
    if (!fromMem || !toMem || toMem.companyId !== fromMem.companyId) {
      throw new AppError(404, "Memory item not found");
    }

    const tenantId = req.auth!.tenantId;
    const edgeId = await tenantTx(async tx => {
      await lockMember(tx, req.auth!, fromMem.companyId);
      const endpoints = [...new Set([data.fromId, data.toId])];
      const count = await tx.memoryItem.count({
        where: { id: { in: endpoints }, companyId: fromMem.companyId, status: "APPROVED" },
      });
      if (count !== endpoints.length) throw new AppError(404, "Memory item not found");
      return addEdge({ ...data, tenantId }, tx);
    }, { isolationLevel: "RepeatableRead" });
    res.status(201).json({ edgeId });
  } catch (err) { next(err); }
});

// POST /api/v1/memory/consolidate — trigger consolidation
memoryRouter.post("/consolidate", memoryConsolidateLimiter, async (req, res, next) => {
  try {
    // BRA-221: every database step of the consolidation runs through tenantTx (app.tenant_id
    // bound, short transactions; the embedding provider is called outside any of them).
    const result = await runConsolidation(req.auth!.tenantId, fn => tenantTx(async tx => {
      await lockConsolidation(tx, req.auth!);
      return fn(tx);
    }, { isolationLevel: "RepeatableRead" }), {
      userId: req.auth!.userId, keyFor: companyId => ownMemoryKey(req.auth!, companyId),
    });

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
