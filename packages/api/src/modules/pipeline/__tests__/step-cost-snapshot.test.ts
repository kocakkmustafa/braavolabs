/**
 * BRA-555: `readRunCostSeed` reads its rows and its sum from ONE snapshot: one `tenantTx` with REPEATABLE READ, and every read goes
 * through that transaction's client (never through the plain `prisma`, which would read a later snapshot and could count a row twice).
 * Rows: PENDING / RUNNING first (never pushed out by the cap).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  txOptions: [] as unknown[],
  txCalls: [] as string[],
  plainCalls: [] as string[],
  findManyArgs: [] as Array<{ where: Record<string, unknown>; take?: number; orderBy?: unknown }>,
  activeRows: [] as Array<{ id: string; status: string; costUsd: unknown }>,
}));

vi.mock("../../../lib/db", () => ({
  prisma: {
    runStep: {
      findMany: async () => { h.plainCalls.push("findMany"); return []; },
      aggregate: async () => { h.plainCalls.push("aggregate"); return { _sum: { costUsd: null } }; },
    },
  },
  tenantTx: async (fn: (tx: unknown) => unknown, options?: unknown) => {
    h.txOptions.push(options);
    return fn({
      runStep: {
        findMany: async (args: { where: Record<string, unknown>; take?: number; orderBy?: unknown }) => {
          h.txCalls.push("findMany");
          h.findManyArgs.push(args);
          return (args.where.status as { in?: string[] } | undefined)?.in ? h.activeRows : [];
        },
        aggregate: async () => { h.txCalls.push("aggregate"); return { _sum: { costUsd: 1.25 } }; },
      },
    });
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { readRunCostSeed } from "../step-cost";

describe("BRA-555: readRunCostSeed reads one snapshot", () => {
  beforeEach(() => {
    h.txOptions.length = 0; h.txCalls.length = 0; h.plainCalls.length = 0; h.findManyArgs.length = 0; h.activeRows = [];
  });

  it("runs ONE tenantTx with REPEATABLE READ and reads rows and sum only through its client", async () => {
    const r = await readRunCostSeed("run-1", "tenant-1");
    expect(h.txOptions).toHaveLength(1);
    expect(h.txOptions[0]).toMatchObject({ isolationLevel: "RepeatableRead" });
    expect(h.txCalls).toContain("aggregate");
    expect(h.txCalls).toContain("findMany");
    expect(h.plainCalls).toEqual([]);
    expect(r.totalUsd).toBe(1.25);
  });

  it("keeps the tenant filter on every read", async () => {
    await readRunCostSeed("run-1", "tenant-1");
    for (const a of h.findManyArgs) expect(a.where).toMatchObject({ runId: "run-1", run: { pipeline: { company: { tenantId: "tenant-1" } } } });
  });

  it("reads PENDING / RUNNING rows in their own capped, ordered query and leaves only the remaining room to finished rows", async () => {
    h.activeRows = Array.from({ length: 3 }, (_, i) => ({ id: `a${i}`, status: "RUNNING", costUsd: 0.1 }));
    const r = await readRunCostSeed("run-1", "tenant-1");
    const [active, rest] = h.findManyArgs;
    expect((active.where.status as { in: string[] }).in).toEqual(["PENDING", "RUNNING"]);
    expect(active.take).toBe(500);
    expect(active.orderBy).toEqual({ id: "asc" });
    expect(rest.take).toBe(497);
    expect(rest.orderBy).toEqual({ id: "asc" });
    expect(r.counted.size).toBe(3);
  });

  it("500 active rows leave no room: the finished-row query does not run", async () => {
    h.activeRows = Array.from({ length: 500 }, (_, i) => ({ id: `a${i}`, status: "PENDING", costUsd: 0.1 }));
    await readRunCostSeed("run-1", "tenant-1");
    expect(h.findManyArgs).toHaveLength(1);
  });
});
