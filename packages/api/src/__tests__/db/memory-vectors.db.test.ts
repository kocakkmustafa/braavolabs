/**
 * Memory vectors on PostgreSQL with the provider's own width: voyage-3 answers with 1024 numbers. The provider is a stub, the
 * column, the comparison and the tenant filter are real. Production code runs on its own connection (the runtime role, if configured).
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const KEY = "test-placeholder-voyage";
/** Texts of one subject point the same way, whatever their words are. */
const SUBJECTS = [/deliver|ship|arriv/i, /invoice|pay/i, /logo|colou?r/i];
const answer = (text: string, width: number) => Array.from({ length: width }, (_, i) => (SUBJECTS[i]?.test(text) ? 1 : 0) + 0.001);

describe.skipIf(!hasTestDb)("memory vectors of the configured provider", () => {
  const db = makeClient();
  let width: number;
  let own: Seed;
  let foreign: Seed;
  let memory: typeof import("@ai-company-os/memory");
  let run: import("@ai-company-os/memory").TenantTxRunner;
  let foreignRun: typeof run;
  let disconnect: () => Promise<void>;
  const provider = vi.fn(async (_url: string, init: { body: string }) => {
    const { input, model } = JSON.parse(init.body) as { input: string[]; model: string };
    expect(model).toBe("voyage-3");
    return Response.json({ data: [{ embedding: answer(input[0]!, width) }] });
  });

  beforeAll(async () => {
    memory = await import("@ai-company-os/memory");
    const { prisma, tenantTx } = await import("../../lib/db");
    const { runWithTenant } = await import("../../lib/tenant-context");
    disconnect = () => prisma.$disconnect();
    own = await seedTenant(db, "vectors-own");
    foreign = await seedTenant(db, "vectors-foreign");
    run = fn => runWithTenant(own.tenantId, () => tenantTx(fn as never)) as never;
    foreignRun = fn => runWithTenant(foreign.tenantId, () => tenantTx(fn as never)) as never;
  });
  beforeEach(async () => {
    width = 1024;
    provider.mockClear();
    vi.stubGlobal("fetch", provider);
    await db.memoryItem.deleteMany({ where: { companyId: { in: [own.companyId, foreign.companyId] } } });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    await dropTenants(db, [own, foreign].filter(Boolean).map(s => s.tenantId));
    await disconnect?.();
    await db.$disconnect();
  });

  const add = async (content: string, seed = own) => (await db.memoryItem.create({
    data: { id: randomUUID(), companyId: seed.companyId, type: "SEMANTIC", status: "APPROVED", content } })).id;
  const search = async (query: string, limit = 10) => {
    const queryEmbedding = await memory.generateEmbedding(query, KEY);
    return run(tx => memory.searchMemory({ tenantId: own.tenantId, companyId: own.companyId, query, queryEmbedding, limit }, tx));
  };
  /** Who saved a memory, as capture.ts records it. */
  const AUTHOR = "author";
  const saved = (...ids: string[]) => db.activityLog.createMany({ data: ids.map(resourceId => ({
    tenantId: own.tenantId, actor: AUTHOR, action: "memory.create", resource: "memory", resourceId })) });
  const as = { userId: AUTHOR, keyFor: async (): Promise<string | undefined> => KEY };
  /** A row as an earlier version could leave it: only the first, wider column filled. */
  const oldVector = (id: string) => db.$executeRawUnsafe(
    "INSERT INTO memory_embeddings (id, memory_item_id, embedding) VALUES ($1, $2, $3::vector)", randomUUID(), id, `[${answer("invoice", 1536).join(",")}]`);
  const stored = (id: string) => db.$queryRawUnsafe<Array<{ old: number | null; now: number | null }>>(
    "SELECT vector_dims(embedding) AS old, vector_dims(embedding_v2) AS now FROM memory_embeddings WHERE memory_item_id = $1", id);

  it("stores what the provider returns and finds a memory by its meaning, without a shared word", async () => {
    const [schedule, bill, theirs] = [await add("Parcels ship on Tuesday"), await add("Invoices go out monthly"), await add("Delivery is on Friday", foreign)];
    for (const id of [schedule, bill]) await memory.embedMemoryItemOutsideTx(own.tenantId, id, run, KEY);
    await memory.embedMemoryItemOutsideTx(foreign.tenantId, theirs, foreignRun, KEY);
    const found = await search("When does it arrive?");
    expect(found.map(r => r.id)).toEqual([schedule, bill]);
    expect(found[0]!.similarity).toBeGreaterThan(0.9);
    expect(found[1]!.similarity).toBeLessThan(0.1);
    expect(await stored(schedule)).toEqual([{ old: null, now: 1024 }]);
    // Again for the same item: replaced, not doubled.
    await memory.embedMemoryItemOutsideTx(own.tenantId, schedule, run, KEY);
    expect(await stored(schedule)).toHaveLength(1);
  });

  it("does not store a vector for another tenant's memory", async () => {
    const theirs = await add("Delivery is on Friday", foreign);
    await expect(memory.embedMemoryItemOutsideTx(own.tenantId, theirs, run, KEY)).rejects.toThrow(/not found/);
    await expect(run(tx => memory.storeEmbedding(own.tenantId, theirs, answer("ship", 1024), tx))).rejects.toThrow(/not found for tenant/);
    expect(await stored(theirs)).toEqual([]);
  });

  it.each([1536, 512])("refuses an answer of %i numbers by name, before the database", async (other) => {
    const id = await add("Parcels ship on Tuesday");
    width = other;
    await expect(memory.embedMemoryItemOutsideTx(own.tenantId, id, run, KEY)).rejects.toMatchObject({ code: "EMBEDDING_DIM_MISMATCH", actual: other });
    await expect(search("arrival")).rejects.toMatchObject({ code: "EMBEDDING_DIM_MISMATCH" });
    expect(await stored(id)).toEqual([]);
  });

  it("keeps memories from before: passed over by the vector search, found by text, filled by a consolidation, once", async () => {
    const [early, bare, fresh] = [await add("Parcels ship on Tuesday"), await add("Shipping is free"), await add("Delivery on Friday")];
    await saved(early, bare, fresh);
    await oldVector(early);
    await memory.embedMemoryItemOutsideTx(own.tenantId, fresh, run, KEY);
    expect((await search("arrival")).map(r => r.id)).toEqual([fresh]);
    const text = await run(tx => memory.searchMemoryText({ tenantId: own.tenantId, companyId: own.companyId, query: "parcels" }, tx));
    expect(text.map(r => r.id)).toEqual([early]);

    provider.mockClear();
    expect(await memory.runConsolidation(own.tenantId, run, as)).toMatchObject({ embeddingsGenerated: 2 });
    expect(provider).toHaveBeenCalledTimes(2);
    expect(await stored(early)).toEqual([{ old: 1536, now: 1024 }]);
    expect((await search("arrival")).map(r => r.id).sort()).toEqual([early, bare, fresh].sort());
    provider.mockClear();
    expect(await memory.runConsolidation(own.tenantId, run, as)).toMatchObject({ embeddingsGenerated: 0 });
    expect(provider).not.toHaveBeenCalled();
  });

  it("without a key of the person asks nobody, stores nothing and leaves the text search working", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
    vi.stubEnv("MEMORY_ALLOW_HASH_EMBEDDING", "");
    const id = await add("Parcels ship on Tuesday");
    await saved(id);
    await expect(memory.embedMemoryItemOutsideTx(own.tenantId, id, run)).rejects.toMatchObject({ code: "MEMORY_SEARCH_DISABLED" });
    await expect(memory.generateEmbedding("arrival")).rejects.toMatchObject({ code: "MEMORY_SEARCH_DISABLED" });
    expect(await memory.runConsolidation(own.tenantId, run, { ...as, keyFor: async () => undefined })).toMatchObject({ embeddingsGenerated: 0 });
    expect(provider).not.toHaveBeenCalled();
    expect(await stored(id)).toEqual([]);
    const text = await run(tx => memory.searchMemoryText({ tenantId: own.tenantId, companyId: own.companyId, query: "parcels" }, tx));
    expect(text.map(r => r.id)).toEqual([id]);
  });

  it("gives a company every result it has, however many nearer vectors other companies hold", async () => {
    const mine = await add("Invoices go out monthly");
    await memory.embedMemoryItemOutsideTx(own.tenantId, mine, run, KEY);
    // Two hundred different vectors, all closer to the question than the company's own.
    await db.$executeRawUnsafe(`INSERT INTO memory_items (id, company_id, type, status, content, updated_at)
      SELECT gen_random_uuid(), $1, 'SEMANTIC', 'APPROVED', g::text, now() FROM generate_series(1, 200) g`, foreign.companyId);
    await db.$executeRawUnsafe(`INSERT INTO memory_embeddings (id, memory_item_id, embedding_v2)
      SELECT gen_random_uuid(), mi.id, (SELECT array_agg(CASE i WHEN 1 THEN 1 WHEN 10 + mi.content::int THEN 0.1 ELSE 0.001 END ORDER BY i)
        FROM generate_series(1, 1024) i)::vector FROM memory_items mi WHERE mi.company_id = $1`, foreign.companyId);
    // Even with an index over all companies, and a planner that would rather use it.
    await expect(db.$transaction(async tx => {
      await tx.$executeRawUnsafe("CREATE INDEX memory_vectors_trial ON memory_embeddings USING hnsw (embedding_v2 vector_cosine_ops)");
      for (const way of ["seqscan", "bitmapscan", "sort"]) await tx.$executeRawUnsafe(`SET LOCAL enable_${way} = off`);
      const found = await memory.searchMemory({ tenantId: own.tenantId, companyId: own.companyId, query: "arrival",
        queryEmbedding: answer("arrival", 1024) }, tx);
      expect(found.map(r => r.id)).toEqual([mine]);
      throw new Error("the index goes away again");
    }, { timeout: 20_000 })).rejects.toThrow(/the index goes away again/);
  });
});
