/**
 * BRA-221 — runConsolidation is tenant-scoped AND runs only through the supplied transaction
 * runner (the API's tenantTx), with cross-tenant NEGATIVE tests.
 *
 * No real DB / network. An in-memory fake evaluates the Prisma `where` shapes the engine emits
 * (equality, null, in, gte/lte/lt, OR, the `company: { tenantId }` relation) against two tenants'
 * data and mutates rows on updateMany, so a wrong-tenant write is visible in the data. This
 * package's own plain client is replaced by a proxy that throws: any step that bypasses the
 * runner fails the test. The embedding provider is a stubbed fetch that records how many
 * transactions are open when it is called.
 *
 * Tenants: A owns co-A1 + co-A2, B owns co-B. Every B row is the twin of an A row that WOULD be
 * promoted / deprecated / embedded / linked if the engine leaked across tenants.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MemoryDb } from "../db";

vi.mock("../db", async (importOriginal) => {
  const real = await importOriginal<typeof import("../db")>();
  const unbound = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        throw new Error("unbound prisma used");
      },
    },
  );
  return { ...real, prisma: unbound };
});

import { runConsolidation } from "../consolidation";
import type { TenantTxRunner } from "../embedding";

const EMBEDDING_DIM = 1536; // width of memory_embeddings.embedding (vector(1536))

type Row = Record<string, any>;
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const vec = () => Array.from({ length: EMBEDDING_DIM }, () => 0.1);

function item(id: string, companyId: string, over: Row = {}): Row {
  return {
    id,
    companyId,
    type: "SEMANTIC",
    status: "CANDIDATE",
    content: `unique content for ${id}`,
    confidence: 0.5,
    useCount: 0,
    createdAt: ago(1),
    lastUsedAt: null,
    promotedAt: null,
    embedding: {}, // already embedded unless a test says otherwise
    metadata: {},
    ...over,
  };
}

function seed() {
  const companies: Row[] = [
    { id: "co-A1", tenantId: "tenant-A" },
    { id: "co-A2", tenantId: "tenant-A" },
    { id: "co-B", tenantId: "tenant-B" },
  ];
  // eligible-for-promotion shape: CANDIDATE, confidence >= 0.7, used >= 3, older than 7 days
  const promotable = { confidence: 0.9, useCount: 5, createdAt: ago(30) };
  const items: Row[] = [
    item("a-promote", "co-A1", promotable),
    item("a-young", "co-A1", { ...promotable, createdAt: ago(1) }), // too young: stays CANDIDATE
    item("a-stale", "co-A1", { status: "APPROVED", lastUsedAt: ago(100) }), // -> DEPRECATED
    item("a-abandoned", "co-A1", { confidence: 0.2, useCount: 0, createdAt: ago(40) }), // -> DEPRECATED
    item("a-noemb", "co-A1", { embedding: null }), // gets an embedding
    // twins in tenant B: would be touched too if the engine leaked
    item("b-promote", "co-B", promotable),
    item("b-stale", "co-B", { status: "APPROVED", lastUsedAt: ago(100) }),
    item("b-abandoned", "co-B", { confidence: 0.2, useCount: 0, createdAt: ago(40) }),
    item("b-noemb", "co-B", { embedding: null }),
    // overlapping APPROVED items (edge candidates): two in A, a twin of the same text in B
    item("a-link1", "co-A1", { status: "APPROVED", lastUsedAt: ago(1), content: "launch campaign audience pricing outreach sequence" }),
    item("a-link2", "co-A1", { status: "APPROVED", lastUsedAt: ago(1), content: "launch campaign audience pricing outreach sequence" }),
    item("b-link1", "co-B", { status: "APPROVED", lastUsedAt: ago(1), content: "launch campaign audience pricing outreach sequence" }),
    // holding-brain: the same procedure in ONE A company and one B company only
    item("a-proc", "co-A1", { type: "PROCEDURAL", status: "APPROVED", confidence: 0.9, lastUsedAt: ago(1), content: "shared procedure text for the holding brain" }),
    item("b-proc", "co-B", { type: "PROCEDURAL", status: "APPROVED", confidence: 0.9, lastUsedAt: ago(1), content: "shared procedure text for the holding brain" }),
  ];
  return { companies, items };
}

function makeFake(opts: { onPromotableRead?: (rows: Row[]) => void } = {}) {
  const data = seed();
  const companyOf = (row: Row) => data.companies.find((c) => c.id === row.companyId);

  function matches(row: Row | undefined, where: Row | undefined): boolean {
    if (!where) return true;
    if (!row) return false;
    return Object.entries(where).every(([key, cond]) => {
      if (key === "OR") return (cond as Row[]).some((w) => matches(row, w));
      if (key === "company") return matches(companyOf(row), cond as Row);
      const val = row[key];
      if (cond === null) return val === null || val === undefined;
      if (cond instanceof Date) return +val === +cond;
      if (typeof cond === "object") {
        return Object.entries(cond as Row).every(([op, x]) => {
          switch (op) {
            case "in": return (x as unknown[]).includes(val);
            case "gte": return val != null && val >= x;
            case "lte": return val != null && val <= x;
            case "lt": return val != null && val < x;
            default: throw new Error(`fake: unsupported operator ${op}`);
          }
        });
      }
      return val === cond;
    });
  }

  const edges: Row[] = [];
  const db = {
    company: {
      findMany: vi.fn(async (args: any) => data.companies.filter((c) => matches(c, args.where))),
    },
    memoryItem: {
      findMany: vi.fn(async (args: any) => {
        let rows = data.items.filter((r) => matches(r, args.where));
        if (args.orderBy?.createdAt === "desc") rows = [...rows].sort((a, b) => +b.createdAt - +a.createdAt);
        if (args.take) rows = rows.slice(0, args.take);
        const isPromotableRead = args.where?.status === "CANDIDATE" && args.where?.confidence?.gte === 0.7;
        if (isPromotableRead) opts.onPromotableRead?.(rows);
        return rows.map((r) => ({ ...r }));
      }),
      updateMany: vi.fn(async (args: any) => {
        const hit = data.items.filter((r) => matches(r, args.where));
        for (const r of hit) Object.assign(r, args.data);
        return { count: hit.length };
      }),
    },
    memoryEdge: {
      upsert: vi.fn(async (args: any) => {
        edges.push(args.create);
        return { id: `edge-${edges.length}`, ...args.create };
      }),
    },
    // storeEmbedding binds [vec, memoryItemId, tenantId, vec]; emulate the INSERT ... SELECT tenant join
    $executeRaw: vi.fn(async (sql: { values: unknown[] }) => {
      const [, itemId, tenantId] = sql.values;
      const row = data.items.find((r) => r.id === itemId);
      if (!row || companyOf(row)?.tenantId !== tenantId) return 0;
      row.embedding = {};
      return 1;
    }),
  };
  return { db, data, edges };
}

let fake: ReturnType<typeof makeFake>;
let events: string[];
let depth: number;

function makeRunner() {
  return async <T>(fn: (tx: MemoryDb) => Promise<T>): Promise<T> => {
    depth++;
    events.push("tx:open");
    try {
      return await fn(fake.db as unknown as MemoryDb);
    } finally {
      depth--;
      events.push("tx:close");
    }
  };
}

const status = (id: string) => fake.data.items.find((r) => r.id === id)!.status;
const hasEmbedding = (id: string) => !!fake.data.items.find((r) => r.id === id)!.embedding;

beforeEach(() => {
  fake = makeFake();
  events = [];
  depth = 0;
  vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      events.push(`fetch@depth${depth}`);
      return { ok: true, status: 200, json: async () => ({ data: [{ embedding: vec() }] }) };
    }),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("runConsolidation (BRA-221)", () => {
  it("tenant A: promotes/deprecates/embeds only A's rows; B's twins are untouched (and the unbound client is never used)", async () => {
    const result = await runConsolidation("tenant-A", makeRunner());

    expect(result.promoted).toBe(1);
    expect(status("a-promote")).toBe("APPROVED");
    expect(status("a-young")).toBe("CANDIDATE");
    expect(status("a-stale")).toBe("DEPRECATED");
    expect(status("a-abandoned")).toBe("DEPRECATED");
    expect(result.deprecated).toBe(2);
    expect(hasEmbedding("a-noemb")).toBe(true);

    // the twins in the other tenant: not promoted, not deprecated, not embedded
    expect(status("b-promote")).toBe("CANDIDATE");
    expect(status("b-stale")).toBe("APPROVED");
    expect(status("b-abandoned")).toBe("CANDIDATE");
    expect(hasEmbedding("b-noemb")).toBe(false);
    // (reaching here without "unbound prisma used" proves every step went through the runner)
  });

  it("tenant B: the mirror image, A's rows are untouched", async () => {
    const result = await runConsolidation("tenant-B", makeRunner());

    expect(result.promoted).toBe(1);
    expect(status("b-promote")).toBe("APPROVED");
    expect(status("b-stale")).toBe("DEPRECATED");
    expect(status("b-abandoned")).toBe("DEPRECATED");
    expect(hasEmbedding("b-noemb")).toBe(true);

    expect(status("a-promote")).toBe("CANDIDATE");
    expect(status("a-stale")).toBe("APPROVED");
    expect(status("a-abandoned")).toBe("CANDIDATE");
    expect(hasEmbedding("a-noemb")).toBe(false);
  });

  it("every memoryItem query and write carries the tenant itself (company: { tenantId }), not only a companyId", async () => {
    await runConsolidation("tenant-A", makeRunner());

    const calls = [...fake.db.memoryItem.findMany.mock.calls, ...fake.db.memoryItem.updateMany.mock.calls];
    expect(calls.length).toBeGreaterThan(5);
    for (const [args] of calls) {
      expect((args as any).where.company).toEqual({ tenantId: "tenant-A" });
    }
    // and the promotion write re-states scope + lifecycle on the write itself
    const promoteWrite = fake.db.memoryItem.updateMany.mock.calls.find(([a]: any) => a.data?.status === "APPROVED")![0] as any;
    expect(promoteWrite.where).toMatchObject({ companyId: "co-A1", status: "CANDIDATE", company: { tenantId: "tenant-A" } });
    expect(promoteWrite.where.id.in).toEqual(["a-promote"]);
  });

  it("an item that left CANDIDATE between the read and the write is not promoted (lifecycle guard)", async () => {
    fake = makeFake({
      onPromotableRead: (rows) => {
        // simulate another writer deprecating the item after this engine read it
        for (const r of rows) fake.data.items.find((x) => x.id === r.id)!.status = "DEPRECATED";
      },
    });
    const result = await runConsolidation("tenant-A", makeRunner());

    expect(result.promoted).toBe(0);
    expect(status("a-promote")).toBe("DEPRECATED");
  });

  it("creates edges only between the tenant's own items (a same-text twin in another tenant is never linked)", async () => {
    const result = await runConsolidation("tenant-A", makeRunner());

    expect(result.edgesCreated).toBeGreaterThanOrEqual(1);
    const ids = fake.edges.flatMap((e) => [e.fromId, e.toId]);
    expect(ids).toContain("a-link1");
    expect(ids.filter((id) => String(id).startsWith("b-"))).toEqual([]);
  });

  it("holding-brain check does not count another tenant's company as the second company", async () => {
    const result = await runConsolidation("tenant-A", makeRunner());
    // the pattern exists in co-A1 (tenant A) and co-B (tenant B): ONE company of A only -> no candidate
    expect(result.holdingBrainCandidates).toBe(0);
  });

  it("the provider is called with NO transaction open; each embedding store is its own transaction", async () => {
    await runConsolidation("tenant-A", makeRunner());

    const fetches = events.filter((e) => e.startsWith("fetch@"));
    expect(fetches.length).toBeGreaterThanOrEqual(1);
    expect(fetches.every((e) => e === "fetch@depth0")).toBe(true);
    expect(depth).toBe(0);
    // storeEmbedding hit the DB only for A's item (tenant re-verified by the INSERT ... SELECT)
    const stored = fake.db.$executeRaw.mock.calls.map(([sql]: any) => sql.values[2]);
    expect(stored.every((t: unknown) => t === "tenant-A")).toBe(true);
  });

  it("refuses a missing or empty tenantId before any query (undefined would otherwise mean 'every tenant')", async () => {
    const inner = makeRunner();
    let runnerCalls = 0;
    const runInTx: TenantTxRunner = (fn) => {
      runnerCalls++;
      return inner(fn);
    };
    await expect(runConsolidation(undefined as unknown as string, runInTx)).rejects.toThrow(/tenantId is required/);
    await expect(runConsolidation("", runInTx)).rejects.toThrow(/tenantId is required/);
    expect(runnerCalls).toBe(0);
    expect(fake.db.company.findMany).not.toHaveBeenCalled();
  });

  it("without a runner it falls back to the package's own plain client (legacy, no RLS binding)", async () => {
    await expect(runConsolidation("tenant-A")).rejects.toThrow(/unbound prisma used/);
  });
});
