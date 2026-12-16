/**
 * BRA-198 — cross-tenant NEGATIVE tests for every packages/memory entry point.
 *
 * No real DB: each test hands the package an in-memory fake `db` (the optional
 * trailing argument). The fake does two things:
 *  1. records the exact query (Prisma `where` / raw SQL text + parameters) so we
 *     can assert the tenant condition is PRESENT in the query itself, and
 *  2. evaluates the Prisma `where` (including relation filters) against two
 *     tenants' data, so a wrong-tenant call must come back empty / throw.
 *
 * Tenants: A owns company co-A (items a1, a2); B owns company co-B (item b1).
 * A planted cross-tenant edge a1 -> b1 simulates data that must never leak.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Prisma } from "@prisma/client";
import type { MemoryDb } from "../db";
import { searchMemory, searchMemoryText } from "../search";
import { storeEmbedding, embedMemoryItem } from "../embedding";
import { storeEpisodicMemory, recallEpisodicMemory } from "../episodic";
import { storeSemanticMemory, recallSemanticMemory } from "../semantic";
import { storeProceduralMemory, recallProceduralMemory } from "../procedural";
import {
  addEdge,
  removeEdge,
  getRelatedMemories,
  findContradictions,
  getSubgraph,
} from "../graph";

// ── fixture data ────────────────────────────────────────────────────────────

type Row = Record<string, any>;

function seed() {
  const companies: Row[] = [
    { id: "co-A", tenantId: "tenant-A" },
    { id: "co-B", tenantId: "tenant-B" },
  ];
  const memoryItems: Row[] = [
    mem("a1", "co-A", "EPISODIC", "alpha launch notes"),
    mem("a2", "co-A", "EPISODIC", "alpha pricing notes"),
    mem("a3", "co-A", "SEMANTIC", "alpha audience insight"),
    mem("a4", "co-A", "PROCEDURAL", "alpha outreach recipe"),
    mem("b1", "co-B", "EPISODIC", "alpha secret of tenant B"),
    mem("b2", "co-B", "SEMANTIC", "alpha secret semantic of B"),
    mem("b3", "co-B", "PROCEDURAL", "alpha secret procedure of B"),
  ];
  const memoryEdges: Row[] = [
    { id: "e1", fromId: "a1", toId: "a2", relation: "supports", weight: 1 },
    // planted cross-tenant edges (must never be traversed / returned)
    { id: "e2", fromId: "a1", toId: "b1", relation: "supports", weight: 1 },
    { id: "e3", fromId: "b1", toId: "a1", relation: "contradicts", weight: 1 },
    { id: "e4", fromId: "a1", toId: "b1", relation: "contradicts", weight: 1 },
  ];
  return { companies, memoryItems, memoryEdges };
}

function mem(id: string, companyId: string, type: string, content: string): Row {
  return {
    id,
    companyId,
    type,
    status: "APPROVED",
    content,
    metadata: {},
    source: null,
    confidence: 0.9,
    useCount: 0,
    createdAt: new Date("2026-01-01"),
  };
}

// ── tiny Prisma `where` evaluator (only the shapes the package emits) ───────

function makeFake() {
  const data = seed();
  const byId = (rows: Row[], id: string) => rows.find((r) => r.id === id);

  const relations: Record<string, Record<string, (row: Row) => Row | undefined>> = {
    memoryItem: { company: (r) => byId(data.companies, r.companyId) },
    memoryEdge: {
      from: (r) => byId(data.memoryItems, r.fromId),
      to: (r) => byId(data.memoryItems, r.toId),
    },
  };
  const relationModel: Record<string, string> = {
    company: "company",
    from: "memoryItem",
    to: "memoryItem",
  };

  function matches(model: string, row: Row | undefined, where: Row | undefined): boolean {
    if (!where) return true;
    if (!row) return false;
    return Object.entries(where).every(([key, cond]) => {
      const rel = relations[model]?.[key];
      if (rel) return matches(relationModel[key], rel(row), cond as Row);
      const val = row[key];
      if (cond && typeof cond === "object" && !(cond instanceof Date)) {
        if ("gte" in cond) return val >= cond.gte;
        if ("in" in cond) return (cond.in as unknown[]).includes(val);
        if ("contains" in cond) {
          return String(val).toLowerCase().includes(String(cond.contains).toLowerCase());
        }
      }
      return val === cond;
    });
  }

  const find = (model: string, rows: Row[]) => (args: { where?: Row; take?: number } = {}) =>
    rows.filter((r) => matches(model, r, args.where)).slice(0, args.take);

  const memoryItemRows = data.memoryItems;
  const db = {
    company: {
      findFirst: vi.fn(async (args: any) => find("company", data.companies)(args)[0] ?? null),
    },
    memoryItem: {
      findMany: vi.fn(async (args: any) => find("memoryItem", memoryItemRows)(args)),
      findFirst: vi.fn(async (args: any) => find("memoryItem", memoryItemRows)(args)[0] ?? null),
      create: vi.fn(async (args: any) => {
        const row = { id: `new-${memoryItemRows.length}`, createdAt: new Date(), ...args.data };
        memoryItemRows.push(row);
        return row;
      }),
      updateMany: vi.fn(async (args: any) => ({
        count: find("memoryItem", memoryItemRows)(args).length,
      })),
    },
    memoryEdge: {
      findMany: vi.fn(async (args: any) => {
        const edges = find("memoryEdge", data.memoryEdges)(args);
        // emulate `include: { to: true }` / `{ from: true }`
        return edges.map((e) => ({
          ...e,
          to: byId(memoryItemRows, e.toId),
          from: byId(memoryItemRows, e.fromId),
        }));
      }),
      upsert: vi.fn(async (args: any) => ({ id: "edge-new", ...args.create })),
      deleteMany: vi.fn(async (args: any) => {
        const hit = find("memoryEdge", data.memoryEdges)(args);
        for (const h of hit) data.memoryEdges.splice(data.memoryEdges.indexOf(h), 1);
        return { count: hit.length };
      }),
    },
    // Raw SQL: record text + params; emulate the DB honouring the tenant param.
    $queryRaw: vi.fn(async (sql: Prisma.Sql) => {
      const { values } = sql;
      // search.ts binds [vec, ...whereValues(tenantId, companyId, ...), vec, limit]
      const tenantId = values.find((v) => typeof v === "string" && v.startsWith("tenant-"));
      const companyId = values.find((v) => typeof v === "string" && v.startsWith("co-"));
      return memoryItemRows
        .filter((i) => {
          const co = byId(data.companies, i.companyId)!;
          return co.tenantId === tenantId && i.companyId === companyId;
        })
        .map((i) => ({ ...i, similarity: 0.5 }));
    }),
    $executeRaw: vi.fn(async (sql: Prisma.Sql) => {
      // embedding.ts binds [vec, memoryItemId, tenantId, vec]
      const [, itemId, tenantId] = sql.values;
      const item = byId(memoryItemRows, itemId as string);
      if (!item) return 0;
      return byId(data.companies, item.companyId)!.tenantId === tenantId ? 1 : 0;
    }),
  };
  return { db, data };
}

let fake: ReturnType<typeof makeFake>;
let db: MemoryDb;
beforeEach(() => {
  fake = makeFake();
  db = fake.db as unknown as MemoryDb;
});

const input = (tenantId: string | undefined, companyId: string) =>
  ({ tenantId, companyId, query: "alpha", limit: 10 }) as any;

// ── searchMemory (vector, raw SQL) ──────────────────────────────────────────

describe("searchMemory (vector)", () => {
  it("carries the tenant condition in the SQL text and parameters", async () => {
    await searchMemory(input("tenant-A", "co-A"), db);
    const sql = fake.db.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain("JOIN companies c ON c.id = mi.company_id");
    expect(sql.sql).toContain("c.tenant_id = ");
    expect(sql.values).toContain("tenant-A");
    expect(sql.values).toContain("co-A");
  });

  it("returns the own tenant's rows", async () => {
    const res = await searchMemory(input("tenant-A", "co-A"), db);
    expect(res.map((r) => r.id).sort()).toEqual(["a1", "a2", "a3", "a4"]);
  });

  it("cross-tenant: tenant B asking for tenant A's company gets nothing", async () => {
    const res = await searchMemory(input("tenant-B", "co-A"), db);
    expect(res).toEqual([]);
    const sql = fake.db.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.values).toContain("tenant-B");
  });

  it("rejects a missing tenantId before touching the db", async () => {
    await expect(searchMemory(input(undefined, "co-A"), db)).rejects.toThrow(/tenantId is required/);
    expect(fake.db.$queryRaw).not.toHaveBeenCalled();
  });
});

// ── searchMemoryText ────────────────────────────────────────────────────────

describe("searchMemoryText", () => {
  it("filters confidence inclusively before limiting the matching rows", async () => {
    fake.data.memoryItems[0].confidence = 0.2;
    const params = { ...input("tenant-A", "co-A"), minConfidence: 0.9, limit: 1, type: "EPISODIC" };
    const results = await searchMemoryText(params, db);
    expect(results.map((row) => row.id)).toEqual(["a2"]);
    expect(await searchMemoryText({ ...params, minConfidence: 1 }, db)).toEqual([]);
  });

  it("retains zero-confidence rows by default and at a zero threshold", async () => {
    fake.data.memoryItems[0].confidence = 0;
    const params = input("tenant-A", "co-A");
    for (const minConfidence of [undefined, 0]) {
      const results = await searchMemoryText({ ...params, minConfidence }, db);
      expect(results.map((row) => row.id)).toContain("a1");
    }
  });

  it("where carries company.tenantId and companyId", async () => {
    await searchMemoryText(input("tenant-A", "co-A"), db);
    const where = fake.db.memoryItem.findMany.mock.calls[0][0].where;
    expect(where.company).toEqual({ tenantId: "tenant-A" });
    expect(where.companyId).toBe("co-A");
  });

  it("own tenant gets rows, wrong tenant gets []", async () => {
    expect((await searchMemoryText(input("tenant-A", "co-A"), db)).length).toBe(4);
    expect(await searchMemoryText(input("tenant-B", "co-A"), db)).toEqual([]);
  });

  it("rejects a missing tenantId", async () => {
    await expect(searchMemoryText(input("", "co-A"), db)).rejects.toThrow(/tenantId is required/);
  });
});

// ── store* ──────────────────────────────────────────────────────────────────

const stores = [
  ["storeEpisodicMemory", storeEpisodicMemory, "EPISODIC"],
  ["storeSemanticMemory", storeSemanticMemory, "SEMANTIC"],
  ["storeProceduralMemory", storeProceduralMemory, "PROCEDURAL"],
] as const;

describe.each(stores)("%s", (_name, store, kind) => {
  const mk = (tenantId: string | undefined, companyId: string) =>
    ({ tenantId, companyId, type: kind, content: "new note", source: "run-1" }) as any;

  it("verifies company -> tenant, then creates a CANDIDATE on the supplied db", async () => {
    const id = await store(mk("tenant-A", "co-A"), db);
    expect(fake.db.company.findFirst.mock.calls[0][0].where).toEqual({
      id: "co-A",
      tenantId: "tenant-A",
    });
    const data = fake.db.memoryItem.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ companyId: "co-A", type: kind, status: "CANDIDATE" });
    expect(id).toBeTruthy();
  });

  it("cross-tenant: writing into another tenant's company throws and creates nothing", async () => {
    await expect(store(mk("tenant-B", "co-A"), db)).rejects.toThrow(/company not found for tenant/);
    expect(fake.db.memoryItem.create).not.toHaveBeenCalled();
  });

  it("rejects a missing tenantId", async () => {
    await expect(store(mk(undefined, "co-A"), db)).rejects.toThrow(/tenantId is required/);
    expect(fake.db.company.findFirst).not.toHaveBeenCalled();
  });
});

// ── recall* ─────────────────────────────────────────────────────────────────

const recalls = [
  ["recallEpisodicMemory", recallEpisodicMemory, "EPISODIC", ["a1", "a2"]],
  ["recallSemanticMemory", recallSemanticMemory, "SEMANTIC", ["a3"]],
  ["recallProceduralMemory", recallProceduralMemory, "PROCEDURAL", ["a4"]],
] as const;

describe.each(recalls)("%s", (_name, recall, kind, ownIds) => {
  it("where and the use-count update both carry the tenant filter", async () => {
    const res = await recall("tenant-A", "co-A", "alpha", 5, db);
    expect(res.map((r) => r.id).sort()).toEqual(ownIds);
    const where = fake.db.memoryItem.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ companyId: "co-A", company: { tenantId: "tenant-A" }, type: kind });
    const upd = fake.db.memoryItem.updateMany.mock.calls[0][0].where;
    expect(upd.company).toEqual({ tenantId: "tenant-A" });
  });

  it("cross-tenant: wrong tenant gets [] and no use-count bump", async () => {
    expect(await recall("tenant-B", "co-A", "alpha", 5, db)).toEqual([]);
    expect(fake.db.memoryItem.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a missing tenantId", async () => {
    await expect(recall("", "co-A", "alpha", 5, db)).rejects.toThrow(/tenantId is required/);
  });
});

// ── graph ───────────────────────────────────────────────────────────────────

describe("getRelatedMemories", () => {
  it("drops neighbours that live in another tenant (outgoing + incoming)", async () => {
    const res = await getRelatedMemories("tenant-A", "a1", undefined, "both", db);
    expect(res.map((r) => r.id)).toEqual(["a2"]); // b1 edges (e2,e3,e4) filtered out
    for (const call of fake.db.memoryEdge.findMany.mock.calls) {
      expect(call[0].where.from).toEqual({ company: { tenantId: "tenant-A" } });
      expect(call[0].where.to).toEqual({ company: { tenantId: "tenant-A" } });
    }
  });

  it("cross-tenant: tenant B asking about tenant A's item gets []", async () => {
    expect(await getRelatedMemories("tenant-B", "a1", undefined, "both", db)).toEqual([]);
    expect(await getRelatedMemories("tenant-B", "b1", undefined, "both", db)).toEqual([]);
  });

  it("rejects a missing tenantId", async () => {
    await expect(getRelatedMemories("", "a1", undefined, "both", db)).rejects.toThrow(
      /tenantId is required/,
    );
  });
});

describe("findContradictions / getSubgraph", () => {
  it("findContradictions never surfaces the other tenant's contradicting item", async () => {
    expect(await findContradictions("tenant-A", "a1", db)).toEqual([]); // e3/e4 point at b1
    expect(await findContradictions("tenant-B", "a1", db)).toEqual([]);
  });

  it("getSubgraph does not traverse into another tenant", async () => {
    const g = await getSubgraph("tenant-A", "a1", 3, db);
    expect([...g.keys()].sort()).toEqual(["a1", "a2"]);
    expect(g.get("a1")!.map((c) => c.targetId)).toEqual(["a2"]);
    const other = await getSubgraph("tenant-B", "a1", 3, db);
    expect(other.get("a1")).toEqual([]);
  });
});

describe("addEdge", () => {
  const edge = (tenantId: string, fromId: string, toId: string) =>
    ({ tenantId, fromId, toId, relation: "supports", weight: 1 }) as any;

  it("creates an edge when both ends belong to the tenant", async () => {
    await expect(addEdge(edge("tenant-A", "a1", "a2"), db)).resolves.toBe("edge-new");
    expect(fake.db.memoryItem.findMany.mock.calls[0][0].where.company).toEqual({
      tenantId: "tenant-A",
    });
  });

  it("cross-tenant: one end in another tenant -> throws, no upsert", async () => {
    await expect(addEdge(edge("tenant-A", "a1", "b1"), db)).rejects.toThrow(/not found for tenant/);
    await expect(addEdge(edge("tenant-A", "b1", "a1"), db)).rejects.toThrow(/not found for tenant/);
    expect(fake.db.memoryEdge.upsert).not.toHaveBeenCalled();
  });

  it("cross-tenant: tenant B cannot link tenant A's items", async () => {
    await expect(addEdge(edge("tenant-B", "a1", "a2"), db)).rejects.toThrow(/not found for tenant/);
    expect(fake.db.memoryEdge.upsert).not.toHaveBeenCalled();
  });

  it("rejects a missing tenantId", async () => {
    await expect(addEdge(edge("", "a1", "a2"), db)).rejects.toThrow(/tenantId is required/);
  });
});

describe("removeEdge", () => {
  it("deleteMany carries the tenant filter on both ends", async () => {
    await removeEdge("tenant-A", "a1", "a2", "supports", db);
    const where = fake.db.memoryEdge.deleteMany.mock.calls[0][0].where;
    expect(where.from).toEqual({ company: { tenantId: "tenant-A" } });
    expect(where.to).toEqual({ company: { tenantId: "tenant-A" } });
    expect(fake.data.memoryEdges.find((e) => e.id === "e1")).toBeUndefined();
  });

  it("cross-tenant: wrong tenant removes nothing", async () => {
    await removeEdge("tenant-B", "a1", "a2", "supports", db);
    await removeEdge("tenant-A", "a1", "b1", "supports", db); // cross edge: not removable by A either
    expect(fake.data.memoryEdges.map((e) => e.id).sort()).toEqual(["e1", "e2", "e3", "e4"]);
  });
});

// ── embedding ───────────────────────────────────────────────────────────────

describe("storeEmbedding", () => {
  it("SQL joins companies and filters by tenant; own item succeeds", async () => {
    const full = Array.from({ length: 1536 }, () => 0.1); // BRA-222: the column is vector(1536)
    const lit = `[${full.join(",")}]`;
    await storeEmbedding("tenant-A", "a1", full, db);
    const sql = fake.db.$executeRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain("JOIN companies c ON c.id = mi.company_id");
    expect(sql.sql).toContain("c.tenant_id = ");
    expect(sql.values).toEqual([lit, "a1", "tenant-A", lit]);
  });

  it("cross-tenant: another tenant's item -> 0 rows affected -> throws", async () => {
    const full = Array.from({ length: 1536 }, () => 0.1);
    await expect(storeEmbedding("tenant-B", "a1", full, db)).rejects.toThrow(/not found for tenant/);
  });

  it("rejects a missing tenantId before touching the db", async () => {
    await expect(storeEmbedding("", "a1", [0.1], db)).rejects.toThrow(/tenantId is required/);
    expect(fake.db.$executeRaw).not.toHaveBeenCalled();
  });
});

describe("embedMemoryItem", () => {
  it("own item: looks up with tenant filter, then stores the embedding", async () => {
    await embedMemoryItem("tenant-A", "a1", db);
    expect(fake.db.memoryItem.findFirst.mock.calls[0][0].where).toEqual({
      id: "a1",
      company: { tenantId: "tenant-A" },
    });
    expect(fake.db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("cross-tenant: another tenant's item -> throws, nothing written", async () => {
    await expect(embedMemoryItem("tenant-B", "a1", db)).rejects.toThrow(/not found/);
    expect(fake.db.$executeRaw).not.toHaveBeenCalled();
  });

  it("rejects a missing tenantId", async () => {
    await expect(embedMemoryItem("", "a1", db)).rejects.toThrow(/tenantId is required/);
  });
});
