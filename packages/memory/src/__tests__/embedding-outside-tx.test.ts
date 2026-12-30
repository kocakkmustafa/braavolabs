/**
 * BRA-202 — the provider network call must not run inside a transaction, and a
 * stalled provider must time out instead of hanging.
 *
 * No real DB / network: a fake `runInTx` records transaction open/close events
 * and a stubbed global fetch records when the provider is called.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MemoryDb } from "../db";
import {
  embedMemoryItemOutsideTx,
  generateEmbedding,
  storeEmbedding,
  EMBEDDING_DIM,
  EmbeddingDimensionError,
} from "../embedding";
import { searchMemory } from "../search";

const TENANT = "tenant-A";
const ITEM = "item-1";
/** A vector with the width of the column (BRA-222: shorter vectors are rejected). */
const vec = (v = 0.1, n = EMBEDDING_DIM) => Array.from({ length: n }, () => v);

function makeTx(events: string[], opts: { content?: string | null; affected?: number } = {}) {
  const content = opts.content === undefined ? "hello world" : opts.content;
  const tx = {
    memoryItem: {
      findFirst: vi.fn(async () => {
        events.push("tx:read");
        return content === null ? null : { content };
      }),
    },
    $executeRaw: vi.fn(async () => {
      events.push("tx:store");
      return opts.affected ?? 1;
    }),
    $queryRaw: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  };
  const runInTx = async <T>(fn: (t: MemoryDb) => Promise<T>): Promise<T> => {
    events.push("tx:open");
    try {
      return await fn(tx as unknown as MemoryDb);
    } finally {
      events.push("tx:close");
    }
  };
  return { tx, runInTx };
}

describe("embedMemoryItemOutsideTx", () => {
  beforeEach(() => {
    vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("calls the provider with NO transaction open (read tx closed, store tx not yet open)", async () => {
    const events: string[] = [];
    const fetchMock = vi.fn(async () => {
      events.push("fetch");
      return { ok: true, status: 200, json: async () => ({ data: [{ embedding: vec() }] }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const { runInTx } = makeTx(events);

    await embedMemoryItemOutsideTx(TENANT, ITEM, runInTx);

    expect(events).toEqual([
      "tx:open",
      "tx:read",
      "tx:close",
      "fetch",
      "tx:open",
      "tx:store",
      "tx:close",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws and never calls the provider when the item is not the tenant's", async () => {
    const events: string[] = [];
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { tx, runInTx } = makeTx(events, { content: null });

    await expect(embedMemoryItemOutsideTx(TENANT, ITEM, runInTx)).rejects.toThrow(/not found/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    // the tenant filter is in the read query itself
    expect(tx.memoryItem.findFirst).toHaveBeenCalledWith({
      where: { id: ITEM, company: { tenantId: TENANT } },
      select: { content: true },
    });
  });

  it("requires a tenantId", async () => {
    const { runInTx } = makeTx([]);
    await expect(embedMemoryItemOutsideTx("", ITEM, runInTx)).rejects.toThrow(/tenantId is required/);
  });

  it("a provider failure leaves no store transaction behind", async () => {
    const events: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
    );
    const { tx, runInTx } = makeTx(events);

    await expect(embedMemoryItemOutsideTx(TENANT, ITEM, runInTx)).rejects.toThrow(/Voyage API error: 503/);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(events).toEqual(["tx:open", "tx:read", "tx:close"]);
  });
});

describe("provider timeout", () => {
  beforeEach(() => {
    vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("passes an abort signal and turns a stalled provider into a timeout error", async () => {
    vi.stubEnv("VOYAGE_TIMEOUT_MS", "150");
    let seenSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: { signal?: AbortSignal }) => {
        seenSignal = init.signal;
        // a provider that never answers: reject only when the signal aborts
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        });
      }),
    );

    const started = Date.now();
    await expect(generateEmbedding("slow")).rejects.toThrow(/Voyage API timeout after 150ms/);
    expect(seenSignal).toBeDefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("ignores an insane VOYAGE_TIMEOUT_MS and uses the 10s default", async () => {
    vi.stubEnv("VOYAGE_TIMEOUT_MS", "0");
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ embedding: vec(1) }] }) })),
    );
    await generateEmbedding("x");
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    timeoutSpy.mockRestore();
  });
});

describe("searchMemory with a precomputed queryEmbedding", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("does not call the provider and binds the supplied vector", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { tx } = makeTx([]);

    await searchMemory(
      { tenantId: TENANT, companyId: "co-A", query: "q", queryEmbedding: vec(0.5) },
      tx as unknown as MemoryDb,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    const sql = tx.$queryRaw.mock.calls[0][0] as { values: unknown[] };
    expect(sql.values).toContain(`[${vec(0.5).join(",")}]`);
  });

  it("rejects a queryEmbedding that is empty or not finite numbers", async () => {
    const { tx } = makeTx([]);
    const base = { tenantId: TENANT, companyId: "co-A", query: "q" };
    await expect(
      searchMemory({ ...base, queryEmbedding: [] }, tx as unknown as MemoryDb),
    ).rejects.toThrow(/queryEmbedding/);
    await expect(
      searchMemory({ ...base, queryEmbedding: [NaN] }, tx as unknown as MemoryDb),
    ).rejects.toThrow(/queryEmbedding/);
    await expect(
      searchMemory({ ...base, queryEmbedding: ["1); DROP TABLE x;--" as unknown as number] }, tx as unknown as MemoryDb),
    ).rejects.toThrow(/queryEmbedding/);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});

// ── BRA-222: embedding width guard (vector(1024)) ───────────────────────────────────────────────
describe("embedding dimension guard (BRA-222)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const provider = (width: number) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ embedding: vec(0.1, width) }] }) })),
    );

  it("voyage-3 returns 1024 numbers: they fit and are stored", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
    provider(1024);
    const { tx, runInTx } = makeTx([]);
    await embedMemoryItemOutsideTx(TENANT, ITEM, runInTx);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("another width: generateEmbedding fails with a named, coded error (no silent bad vector)", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
    provider(1536);
    const err = await generateEmbedding("x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingDimensionError);
    const e = err as EmbeddingDimensionError;
    expect(e.code).toBe("EMBEDDING_DIM_MISMATCH");
    expect(e.actual).toBe(1536);
    expect(e.message).toMatch(/got 1536, expected 1024/);
  });

  it("embedMemoryItemOutsideTx rejects with the dimension error and opens NO store transaction", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
    provider(1536);
    const events: string[] = [];
    const { tx, runInTx } = makeTx(events);
    await expect(embedMemoryItemOutsideTx(TENANT, ITEM, runInTx)).rejects.toBeInstanceOf(EmbeddingDimensionError);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(events).toEqual(["tx:open", "tx:read", "tx:close"]);
  });

  it("storeEmbedding refuses a wrong-width vector before it reaches the database", async () => {
    const { tx } = makeTx([]);
    await expect(
      storeEmbedding(TENANT, ITEM, vec(0.1, 1536), tx as unknown as MemoryDb),
    ).rejects.toBeInstanceOf(EmbeddingDimensionError);
    await expect(
      storeEmbedding(TENANT, ITEM, vec(0.1, EMBEDDING_DIM + 1), tx as unknown as MemoryDb),
    ).rejects.toBeInstanceOf(EmbeddingDimensionError);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("searchMemory refuses a wrong-width queryEmbedding and runs no query", async () => {
    const { tx } = makeTx([]);
    await expect(
      searchMemory(
        { tenantId: TENANT, companyId: "co-A", query: "q", queryEmbedding: vec(0.5, 1536) },
        tx as unknown as MemoryDb,
      ),
    ).rejects.toBeInstanceOf(EmbeddingDimensionError);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("the default path (no VOYAGE_API_KEY, hash embedding) is exactly the column width and stores", async () => {
    vi.stubEnv("VOYAGE_API_KEY", "");
    const events: string[] = [];
    const { tx, runInTx } = makeTx(events);
    expect(await generateEmbedding("hello world")).toHaveLength(EMBEDDING_DIM);
    await embedMemoryItemOutsideTx(TENANT, ITEM, runInTx);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe("BRA-222: malformed provider responses", () => {
  beforeEach(() => { vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage"); });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ["missing item", { data: [] }],
    ["missing embedding", { data: [{}] }],
    ["string instead of vector", { data: [{ embedding: "x".repeat(EMBEDDING_DIM) }] }],
    ["null coordinate", { data: [{ embedding: [null, ...vec().slice(1)] }] }],
    ["zero norm", { data: [{ embedding: vec(0) }] }],
    ["underflowing norm", { data: [{ embedding: vec(1e-30) }] }],
    ["overflowing norm", { data: [{ embedding: vec(1e30) }] }],
    ["overflowing sum of squares", { data: [{ embedding: vec(1e18) }] }],
  ])("rejects %s before opening the write transaction", async (_, response) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(response)));
    const events: string[] = [];
    const { tx, runInTx } = makeTx(events);
    await expect(embedMemoryItemOutsideTx(TENANT, ITEM, runInTx)).rejects.toMatchObject({ code: "EMBEDDING_INVALID_RESPONSE" });
    expect(events).toEqual(["tx:open", "tx:read", "tx:close"]);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("rejects non-finite, zero and sparse vectors before either database operation", async () => {
    const { tx } = makeTx([]);
    const db = tx as unknown as MemoryDb;
    const sparse = vec();
    delete sparse[2];
    for (const embedding of [vec(Infinity), vec(NaN), vec(0), sparse]) {
      await expect(storeEmbedding(TENANT, ITEM, embedding, db)).rejects.toMatchObject({ code: "EMBEDDING_INVALID_RESPONSE" });
      await expect(searchMemory({ tenantId: TENANT, companyId: "co", query: "q", queryEmbedding: embedding }, db))
        .rejects.toMatchObject({ code: "EMBEDDING_INVALID_RESPONSE" });
    }
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});
