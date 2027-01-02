/**
 * BRA-222 — without an embedding key, production must report "memory search disabled"
 * instead of silently producing meaningless hash vectors; plus a golden-data recall test.
 * No DB, no provider call: fixtures only.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { MemoryDb } from "../db";
import {
  generateEmbedding,
  embedMemoryItemOutsideTx,
  isMemorySearchEnabled,
  MemorySearchDisabledError,
  EMBEDDING_DIM,
} from "../embedding";
import { searchMemory } from "../search";

afterEach(() => vi.unstubAllEnvs());

describe("generateEmbedding without a key of the person, whatever the server's environment holds", () => {
  it("production, no key: rejects with MemorySearchDisabledError (code MEMORY_SEARCH_DISABLED)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
    vi.stubEnv("MEMORY_ALLOW_HASH_EMBEDDING", "");
    expect(isMemorySearchEnabled()).toBe(false);
    const err = await generateEmbedding("hello").catch((e) => e);
    expect(err).toBeInstanceOf(MemorySearchDisabledError);
    expect(err.code).toBe("MEMORY_SEARCH_DISABLED");
  });

  it("test mode keeps the deterministic hash embedding at the column width", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
    expect(isMemorySearchEnabled()).toBe(true);
    expect(await generateEmbedding("hello world")).toHaveLength(EMBEDDING_DIM);
  });

  it("an explicit flag enables the hash embedding outside test mode", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
    vi.stubEnv("MEMORY_ALLOW_HASH_EMBEDDING", "1");
    expect(await generateEmbedding("hello world")).toHaveLength(EMBEDDING_DIM);
  });

  it("embedMemoryItemOutsideTx rejects before opening any transaction when disabled", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
    const runInTx = vi.fn();
    vi.stubEnv("MEMORY_ALLOW_HASH_EMBEDDING", "");
    await expect(embedMemoryItemOutsideTx("tenant-A", "item-1", runInTx)).rejects.toBeInstanceOf(
      MemorySearchDisabledError,
    );
    expect(runInTx).not.toHaveBeenCalled();
  });

  it("searchMemory without a precomputed embedding rejects as disabled and runs no SQL", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
    const queryRaw = vi.fn();
    const db = { $queryRaw: queryRaw } as unknown as MemoryDb;
    await expect(
      searchMemory({ tenantId: "tenant-A", companyId: "co-A", query: "q" }, db),
    ).rejects.toBeInstanceOf(MemorySearchDisabledError);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});

// Golden recall: fixed corpus + fixture vectors. The fake `$queryRaw` mimics pgvector: it ranks
// the corpus by cosine similarity to the bound query vector (parsed from the `[..]` string
// parameter), so the test pins searchMemory's ranking contract without a database.

/** Unit vector of column width with weight on the given axes. */
function fixture(axes: Record<number, number>): number[] {
  const v = new Array<number>(EMBEDDING_DIM).fill(0);
  for (const [i, w] of Object.entries(axes)) v[Number(i)] = w;
  const mag = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / mag);
}
const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

const CORPUS = [
  { id: "m-deploy", content: "Deploys go through the release gate", vec: fixture({ 0: 1, 1: 0.2 }) },
  { id: "m-billing", content: "Invoices are issued monthly", vec: fixture({ 10: 1, 11: 0.3 }) },
  { id: "m-onboarding", content: "New tenants get a welcome run", vec: fixture({ 20: 1 }) },
  { id: "m-release", content: "Release notes are drafted before the gate", vec: fixture({ 0: 0.8, 1: 0.6 }) },
];

function makeDb() {
  const $queryRaw = vi.fn(async (sql: { values: unknown[] }) => {
    const vecStr = sql.values.find((v) => typeof v === "string" && v.startsWith("[")) as string;
    const q = JSON.parse(vecStr) as number[];
    expect(q).toHaveLength(EMBEDDING_DIM);
    return CORPUS.map((m) => ({
      id: m.id,
      content: m.content,
      type: "SEMANTIC",
      status: "APPROVED",
      confidence: 0.9,
      metadata: null,
      similarity: cosine(q, m.vec),
    }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);
  });
  return { db: { $queryRaw } as unknown as MemoryDb, $queryRaw };
}

describe("golden recall (fixture embeddings)", () => {
  const base = { tenantId: "tenant-A", companyId: "co-A", query: "release gate" };

  it("ranks the nearest memories first and exposes the similarity", async () => {
    const { db } = makeDb();
    const out = await searchMemory({ ...base, queryEmbedding: fixture({ 0: 1, 1: 0.3 }) }, db);
    expect(out.map((r) => r.id).slice(0, 2)).toEqual(["m-deploy", "m-release"]);
    expect(out[0].similarity).toBeGreaterThan(out[1].similarity);
    expect(out[1].similarity).toBeGreaterThan(out[2].similarity);
    expect(out[0].similarity).toBeGreaterThan(0.99);
  });

  it("a different query recalls a different top hit", async () => {
    const { db } = makeDb();
    const out = await searchMemory({ ...base, queryEmbedding: fixture({ 10: 1, 11: 0.2 }) }, db);
    expect(out[0].id).toBe("m-billing");
  });

  it("every fixture vector has exactly the column width (vector(1024))", () => {
    for (const m of CORPUS) expect(m.vec).toHaveLength(EMBEDDING_DIM);
  });

  it("a vector of another width is rejected before any SQL", async () => {
    const { db, $queryRaw } = makeDb();
    await expect(
      searchMemory({ ...base, queryEmbedding: new Array(1536).fill(0.1) }, db),
    ).rejects.toMatchObject({ code: "EMBEDDING_DIM_MISMATCH" });
    expect($queryRaw).not.toHaveBeenCalled();
  });
});
