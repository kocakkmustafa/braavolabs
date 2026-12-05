/**
 * Memory consolidation cron (BRA-221 follow-up, "tenant-less sweep"): the cross-tenant part is ONLY
 * the company listing. Every company's promote/deprecate/log runs as ONE tenantTx under THAT company's
 * own tenant, filters on `company.tenantId`, and one failing company does not stop the others.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Item = {
  id: string;
  companyId: string;
  status: string;
  confidence: number;
  useCount: number;
  lastUsedAt: Date | null;
};

const state = vi.hoisted(() => ({
  companies: [] as Array<{ id: string; tenantId: string }>,
  /** who REALLY owns each company (the listing below can be stale/wrong on purpose) */
  owner: {} as Record<string, string>,
  items: [] as Array<Record<string, unknown>>,
  txTenants: [] as Array<string | undefined>,
  logs: [] as Array<Record<string, unknown>>,
  failTenant: null as string | null,
  listError: null as Error | null,
}));

vi.mock("../../../lib/db", () => {
  const prisma = {
    // System-scoped listing; NO memoryItem / activityLog here: those must go through tenantTx.
    company: {
      findMany: async () => {
        if (state.listError) throw state.listError;
        return state.companies;
      },
    },
  };
  const tx = {
    memoryItem: {
      // Honest fake of the where-clause: companyId, optional company.tenantId, status, thresholds.
      updateMany: async (a: {
        where: {
          companyId: string;
          company?: { tenantId: string };
          status: string;
          confidence?: { gte: number };
          useCount?: { gte: number };
          lastUsedAt?: { not: null; lt: Date };
        };
        data: { status: string };
      }) => {
        let count = 0;
        for (const raw of state.items) {
          const it = raw as Item;
          if (it.companyId !== a.where.companyId) continue;
          if (a.where.company && state.owner[it.companyId] !== a.where.company.tenantId) continue;
          if (it.status !== a.where.status) continue;
          if (a.where.confidence && !(it.confidence >= a.where.confidence.gte)) continue;
          if (a.where.useCount && !(it.useCount >= a.where.useCount.gte)) continue;
          if (a.where.lastUsedAt) {
            // honest fake of { not: null, lt }: both parts are read from the where-clause
            if (a.where.lastUsedAt.not === null && it.lastUsedAt === null) continue;
            if (it.lastUsedAt !== null && !(it.lastUsedAt < a.where.lastUsedAt.lt)) continue;
          }
          it.status = a.data.status;
          count += 1;
        }
        return { count };
      },
    },
    activityLog: {
      create: async (a: { data: Record<string, unknown> }) => {
        state.logs.push(a.data);
        return {};
      },
    },
  };
  return {
    prisma,
    // Mirrors the real contract: a tenant context must be bound when the unit starts.
    tenantTx: async (fn: (t: typeof tx) => unknown) => {
      const { currentTenantId } = await import("../../../lib/tenant-context");
      const tenant = currentTenantId();
      state.txTenants.push(tenant);
      if (state.failTenant !== null && tenant === state.failTenant) throw new Error("boom");
      return fn(tx);
    },
  };
});

import { logger } from "../../../lib/logger";
import { runConsolidation } from "../consolidation-cron";

const OLD = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);

function item(id: string, companyId: string, over: Partial<Item> = {}): Record<string, unknown> {
  return { id, companyId, status: "CANDIDATE", confidence: 0.9, useCount: 5, lastUsedAt: null, ...over };
}
const statusOf = (id: string) => (state.items.find((i) => i.id === id) as Item).status;

beforeEach(() => {
  vi.clearAllMocks();
  state.companies = [
    { id: "c1", tenantId: "t1" },
    { id: "c2", tenantId: "t2" },
  ];
  state.owner = { c1: "t1", c2: "t2", cx: "t2" };
  state.items = [
    item("a", "c1"),
    item("b", "c1", { status: "APPROVED", lastUsedAt: OLD }),
    item("c", "c2"),
    item("low", "c1", { confidence: 0.5 }),
  ];
  state.txTenants = [];
  state.logs = [];
  state.failTenant = null;
  state.listError = null;
});

describe("memory consolidation cron — tenant scoping", () => {
  it("runs each company's unit in ONE tenantTx bound to that company's own tenant", async () => {
    await runConsolidation();
    expect(state.txTenants).toEqual(["t1", "t2"]);
    expect(statusOf("a")).toBe("APPROVED"); // promoted
    expect(statusOf("b")).toBe("DEPRECATED"); // stale
    expect(statusOf("c")).toBe("APPROVED");
    expect(statusOf("low")).toBe("CANDIDATE"); // below the confidence bar
    expect(state.logs).toEqual([
      expect.objectContaining({ tenantId: "t1", resourceId: "c1", details: { promoted: 1, deprecated: 1 } }),
      expect.objectContaining({ tenantId: "t2", resourceId: "c2", details: { promoted: 1, deprecated: 0 } }),
    ]);
  });

  it("NEGATIVE (foreign tenant): a company listed under the wrong tenant is not touched", async () => {
    // The listing claims cx belongs to t1, but t2 owns it. The write filter names company.tenantId,
    // so nothing of t2's is promoted/deprecated and no log row is written for it.
    state.companies = [{ id: "cx", tenantId: "t1" }];
    state.items = [item("x", "cx"), item("y", "cx", { status: "APPROVED", lastUsedAt: OLD })];
    await runConsolidation();
    expect(statusOf("x")).toBe("CANDIDATE");
    expect(statusOf("y")).toBe("APPROVED");
    expect(state.logs).toEqual([]);
  });

  it("thresholds: confidence 0.8 and use count 3 promote; below either does not; stale needs a lastUsedAt older than 90 days", async () => {
    state.items = [
      item("edge", "c1", { confidence: 0.8, useCount: 3 }),
      item("lowc", "c1", { confidence: 0.79, useCount: 9 }),
      item("lowu", "c1", { confidence: 0.99, useCount: 2 }),
      item("never-used", "c1", { status: "APPROVED", lastUsedAt: null }),
      item("recent", "c1", { status: "APPROVED", lastUsedAt: new Date() }),
      item("stale", "c1", { status: "APPROVED", lastUsedAt: OLD }),
    ];
    await runConsolidation();
    expect(statusOf("edge")).toBe("APPROVED");
    expect(statusOf("lowc")).toBe("CANDIDATE");
    expect(statusOf("lowu")).toBe("CANDIDATE");
    expect(statusOf("never-used")).toBe("APPROVED"); // lastUsedAt null is never deprecated
    expect(statusOf("recent")).toBe("APPROVED");
    expect(statusOf("stale")).toBe("DEPRECATED");
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      expect.objectContaining({ totalPromoted: 1, totalDeprecated: 1, companiesProcessed: 2, companiesFailed: 0 }),
      "Memory consolidation completed",
    );
  });

  it("does not write an activity log when nothing changed", async () => {
    state.items = [item("low", "c1", { confidence: 0.5 })];
    await runConsolidation();
    expect(state.logs).toEqual([]);
  });

  it("a failing company does not stop the others (before: one error aborted the whole sweep)", async () => {
    state.failTenant = "t1";
    await runConsolidation();
    expect(statusOf("a")).toBe("CANDIDATE"); // c1's unit failed
    expect(statusOf("c")).toBe("APPROVED"); // c2 still processed
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: "c1", tenantId: "t1" }),
      "Memory consolidation failed for company",
    );
    // a sweep with failures is a WARN (not the normal "completed" info line)
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.objectContaining({ totalPromoted: 1, companiesProcessed: 1, companiesFailed: 1 }),
      "Memory consolidation completed with failures",
    );
    expect(vi.mocked(logger.info)).not.toHaveBeenCalledWith(expect.anything(), "Memory consolidation completed");
  });

  it("a failing company listing is logged and no tenant unit starts", async () => {
    state.listError = new Error("db down");
    await runConsolidation();
    expect(state.txTenants).toEqual([]);
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      expect.objectContaining({ error: state.listError }),
      "Memory consolidation failed",
    );
  });
});
