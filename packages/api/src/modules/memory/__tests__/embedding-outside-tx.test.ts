/**
 * BRA-202 — API side: the search route computes the query embedding BEFORE the
 * tenantTx opens, and embedInBackground runs the provider call outside any tx.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const events = vi.hoisted(() => [] as string[]);
const generateEmbedding = vi.hoisted(() => vi.fn());
const searchMemory = vi.hoisted(() => vi.fn());
const searchMemoryText = vi.hoisted(() => vi.fn());
const embedMemoryItemOutsideTx = vi.hoisted(() => vi.fn());
const ownMemoryKey = vi.hoisted(() => vi.fn());
const tenantTxMock = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    company: { findFirst: vi.fn().mockResolvedValue({ id: "co-1" }) },
    activityLog: { create: vi.fn().mockResolvedValue({}) },
  },
  tenantTx: (fn: (tx: unknown) => Promise<unknown>) => tenantTxMock(fn),
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../services/member-provider-key", () => ({ ownMemoryKey: (...a: unknown[]) => ownMemoryKey(...a) }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@ai-company-os/memory", () => ({
  generateEmbedding: (...a: unknown[]) => generateEmbedding(...a),
  searchMemory: (...a: unknown[]) => searchMemory(...a),
  searchMemoryText: (...a: unknown[]) => searchMemoryText(...a),
  embedMemoryItemOutsideTx: (...a: unknown[]) => embedMemoryItemOutsideTx(...a),
  storeEpisodicMemory: vi.fn(),
  storeSemanticMemory: vi.fn(),
  storeProceduralMemory: vi.fn(),
  addEdge: vi.fn(),
  getRelatedMemories: vi.fn(),
  runConsolidation: vi.fn(),
}));

import { memoryRouter } from "../router";
import { embedInBackground } from "../embed-background";

function getPost(router: Router, path: string) {
  const layer = (router as any).stack.find((l: any) => l.route && l.route.path === path && l.route.methods.post);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void>;
}

async function invokeSearch(body: Record<string, unknown>) {
  const res: any = { body: undefined, json(p: unknown) { this.body = p; return this; } };
  let nextErr: any;
  await getPost(memoryRouter, "/search")(
    { auth: { tenantId: "tenant-1", userId: "u" }, body },
    res,
    (e?: any) => { nextErr = e; },
  );
  return { res, nextErr };
}

beforeEach(() => {
  events.length = 0;
  ownMemoryKey.mockReset().mockResolvedValue("own-key");
  generateEmbedding.mockReset().mockImplementation(async () => { events.push("embed"); return [0.1, 0.2]; });
  searchMemory.mockReset().mockImplementation(async () => { events.push("search"); return []; });
  searchMemoryText.mockReset().mockResolvedValue([]);
  embedMemoryItemOutsideTx.mockReset().mockResolvedValue(undefined);
  tenantTxMock.mockReset().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
    events.push("tx:open");
    try { return await fn({ tag: "tx", $queryRaw: async () => [{ role: "OWNER" }] }); } finally { events.push("tx:close"); }
  });
});

describe("POST /memory/search (BRA-202)", () => {
  it("vector mode: the query embedding is computed before the transaction opens and handed to searchMemory", async () => {
    const { res, nextErr } = await invokeSearch({ companyId: "co-1", query: "hello" });
    expect(nextErr).toBeUndefined();
    expect(res.body).toEqual([]);
    expect(events).toEqual(["embed", "tx:open", "search", "tx:close"]);
    expect(generateEmbedding).toHaveBeenCalledWith("hello", "own-key");
    expect(ownMemoryKey).toHaveBeenCalledWith({ tenantId: "tenant-1", userId: "u" }, "co-1");
    expect(searchMemory).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-1", companyId: "co-1", queryEmbedding: [0.1, 0.2] }),
      expect.objectContaining({ tag: "tx" }),
    );
  });

  it.each(["vector", "hybrid"])("BRA-222: no key of the person (%s) -> text search and a header that says so", async (mode) => {
    ownMemoryKey.mockResolvedValue(undefined);
    generateEmbedding.mockRejectedValueOnce(Object.assign(new Error("disabled"), { code: "MEMORY_SEARCH_DISABLED" }));
    searchMemoryText.mockResolvedValue([{ id: "m", type: "SEMANTIC", content: "hello", confidence: 1, similarity: 0 }]);
    const headers: Record<string, string> = {};
    const res: any = {
      body: undefined,
      setHeader(k: string, v: string) { headers[k] = v; },
      json(p: unknown) { this.body = p; return this; },
    };
    let nextErr: any;
    await getPost(memoryRouter, "/search")(
      { auth: { tenantId: "tenant-1", userId: "u" }, body: { companyId: "co-1", query: "hello", mode } },
      res,
      (e?: any) => { nextErr = e; },
    );
    expect(nextErr).toBeUndefined();
    expect(generateEmbedding).toHaveBeenCalledWith("hello", undefined);
    expect(res.body).toEqual([{ id: "m", type: "SEMANTIC", content: "hello", confidence: 1, similarity: 0 }]);
    expect(headers["X-Memory-Search-Disabled"]).toBe("true");
    expect(searchMemory).not.toHaveBeenCalled();
  });

  it("text mode: no embedding is generated", async () => {
    await invokeSearch({ companyId: "co-1", query: "hello", mode: "text" });
    expect(generateEmbedding).not.toHaveBeenCalled();
    expect(searchMemoryText).toHaveBeenCalledTimes(1);
    expect(tenantTxMock).toHaveBeenCalledTimes(1);
  });

  it("a provider failure rejects before any transaction is opened", async () => {
    generateEmbedding.mockRejectedValueOnce(new Error("Voyage API timeout after 10000ms"));
    const { nextErr } = await invokeSearch({ companyId: "co-1", query: "hello" });
    expect(nextErr?.message).toMatch(/timeout/);
    expect(tenantTxMock).not.toHaveBeenCalled();
    expect(searchMemory).not.toHaveBeenCalled();
  });
});

describe("embedInBackground (BRA-202)", () => {
  it("delegates to the outside-tx embedder with a tenantTx runner", async () => {
    embedInBackground("tenant-1", "mem-1", { userId: "u", companyId: "co-1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(ownMemoryKey).toHaveBeenCalledWith({ tenantId: "tenant-1", userId: "u" }, "co-1");
    expect(embedMemoryItemOutsideTx).toHaveBeenCalledTimes(1);
    const [tenantId, memoryId, runInTx, key] = embedMemoryItemOutsideTx.mock.calls[0];
    expect([tenantId, memoryId, key]).toEqual(["tenant-1", "mem-1", "own-key"]);
    // the runner opens a real tenantTx per call
    await runInTx(async () => "ok");
    expect(tenantTxMock).toHaveBeenCalledTimes(1);
  });

  it("never throws: a failing embed is logged, not propagated", async () => {
    embedMemoryItemOutsideTx.mockRejectedValueOnce(new Error("boom"));
    expect(() => embedInBackground("tenant-1", "mem-1", { userId: "u", companyId: "co-1" })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
