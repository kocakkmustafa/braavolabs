/**
 * BRA-221 — POST /memory/consolidate hands the memory package a tenantTx runner, so every
 * database step of the consolidation runs on a connection with app.tenant_id bound.
 * No DB: the memory package, tenantTx and the middleware are mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const runConsolidation = vi.hoisted(() => vi.fn());
const tenantTxMock = vi.hoisted(() => vi.fn());
const activityCreate = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: { activityLog: { create: (...a: unknown[]) => activityCreate(...a) } },
  tenantTx: (fn: (tx: unknown) => Promise<unknown>) => tenantTxMock(fn),
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@ai-company-os/memory", () => ({
  generateEmbedding: vi.fn(),
  searchMemory: vi.fn(),
  searchMemoryText: vi.fn(),
  embedMemoryItemOutsideTx: vi.fn(),
  storeEpisodicMemory: vi.fn(),
  storeSemanticMemory: vi.fn(),
  storeProceduralMemory: vi.fn(),
  addEdge: vi.fn(),
  getRelatedMemories: vi.fn(),
  runConsolidation: (...a: unknown[]) => runConsolidation(...a),
}));

import { memoryRouter } from "../router";

function getPost(router: Router, path: string) {
  const layer = (router as any).stack.find((l: any) => l.route && l.route.path === path && l.route.methods.post);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void>;
}

beforeEach(() => {
  runConsolidation.mockReset().mockResolvedValue({ promoted: 0, deprecated: 0, edgesCreated: 0, holdingBrainCandidates: 0, embeddingsGenerated: 0 });
  activityCreate.mockReset().mockResolvedValue({});
  tenantTxMock.mockReset().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({ tag: "tx", $queryRaw: async () => [{ role: "OWNER" }] }));
});

describe("POST /memory/consolidate (BRA-221)", () => {
  it("passes the caller's tenant and a runner that opens a tenantTx per database step", async () => {
    const res: any = { body: undefined, json(p: unknown) { this.body = p; return this; } };
    let nextErr: unknown;
    await getPost(memoryRouter, "/consolidate")(
      { auth: { tenantId: "tenant-1", userId: "u-1" }, body: {} },
      res,
      (e?: unknown) => { nextErr = e; },
    );

    expect(nextErr).toBeUndefined();
    expect(runConsolidation).toHaveBeenCalledTimes(1);
    const [tenantId, runInTx, embedAs] = runConsolidation.mock.calls[0];
    expect(tenantId).toBe("tenant-1");
    expect(typeof runInTx).toBe("function");
    // only the caller's own text; MEMBER_PROVIDER_KEYS is off here, so there is no key
    expect(embedAs.userId).toBe("u-1");
    expect(await embedAs.keyFor("co-1")).toBeUndefined();

    // nothing ran on the unbound client yet; each runner call is its own tenantTx
    expect(tenantTxMock).not.toHaveBeenCalled();
    expect(await runInTx(async (tx: unknown) => tx)).toMatchObject({ tag: "tx" });
    await runInTx(async () => "second");
    expect(tenantTxMock).toHaveBeenCalledTimes(2);

    expect(res.body).toMatchObject({ promoted: 0 });
    expect(activityCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ tenantId: "tenant-1", action: "memory.consolidate" }) }),
    );
  });
});
