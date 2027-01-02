/**
 * Whose key makes memory vectors: only the person's own, and only for their own text. The real routes, the real database and the
 * real encryption; the provider is a stub that records which key each text came with.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

const redisUrl = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;
bindEnvToTestDb();

describe.skipIf(!hasTestDb || !redisUrl)("memory vectors with the person's own key", () => {
  const secret = "test-only-memory-own-key-secret-123456";
  const http = globalThis.fetch;
  const db = makeClient();
  const tenants: string[] = [];
  /** [key, text] of every request that reached the provider. */
  let sent: string[][];
  let base: string;
  let own: Seed;
  let alice: string;
  let bob: string;
  let stop: () => Promise<void>;
  let service: typeof import("../../services/member-provider-key");
  let inTenant: <T>(work: () => Promise<T>) => Promise<T>;

  const provider = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    expect(url).toBe("https://api.voyageai.com/v1/embeddings");
    sent.push([init.headers.Authorization!.replace("Bearer ", ""), JSON.parse(init.body).input[0]]);
    return Response.json({ data: [{ embedding: Array.from({ length: 1024 }, () => 0.5) }] });
  });

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", secret);
    vi.stubEnv("REDIS_URL", redisUrl!);
    const { memoryRouter } = await import("../../modules/memory/router");
    const { memberProviderKeysRouter } = await import("../../modules/settings/member-provider-keys-router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    const { runWithTenant } = await import("../../lib/tenant-context");
    service = await import("../../services/member-provider-key");
    inTenant = work => runWithTenant(own.tenantId, work);
    const server = express().use(express.json()).use("/memory", memoryRouter).use("/keys", memberProviderKeysRouter)
      .use(errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = async () => {
      await new Promise<void>(r => server.close(() => r()));
      redis.disconnect();
      await dropTenants(db, tenants);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
    };
  }, 30_000);
  afterAll(async () => { await stop?.(); vi.unstubAllEnvs(); });

  async function person(seed: Seed, role: "OWNER" | "MEMBER", consent = true) {
    const id = randomUUID();
    await db.user.create({ data: { id, email: `${id}@example.invalid`, tenantId: seed.tenantId, role, aiConsentAt: consent ? new Date() : null } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "OWNER" } });
    return id;
  }
  beforeEach(async () => {
    // As on a server: no stand-in for a missing key, and a key of the server that must never be used.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MEMORY_ALLOW_HASH_EMBEDDING", "");
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
    vi.stubGlobal("fetch", provider);
    sent = [];
    own = await seedTenant(db, "own-key");
    tenants.push(own.tenantId);
    alice = await person(own, "OWNER");
    bob = await person(own, "OWNER");
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.stubEnv("JWT_SECRET", secret); });

  const call = async (userId: string, method: string, path: string, body?: object, tenantId = own.tenantId) => {
    const r = await http(base + path, { method, ...(body && { body: JSON.stringify(body) }), headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "OWNER" }, secret) } });
    const text = await r.text();
    return { status: r.status, disabled: r.headers.get("x-memory-search-disabled"), body: text ? JSON.parse(text) : undefined };
  };
  const setKey = async (userId: string, apiKey: string, companyId = own.companyId) =>
    expect((await call(userId, "PUT", `/keys/${companyId}/VOYAGE`, { apiKey })).status).toBe(204);
  const search = (userId: string, query: string, mode?: string) =>
    call(userId, "POST", "/memory/search", { companyId: own.companyId, query, ...(mode && { mode }) });
  const save = async (userId: string, content: string) => {
    const scope = { version: "memory-capture.v1", companyId: own.companyId, type: "SEMANTIC", origin: "manual" };
    const revision = (await call(userId, "POST", "/memory/capture-consent", { ...scope, action: "STATUS" })).body.revision;
    const allow = await call(userId, "POST", "/memory/capture-consent",
      { ...scope, action: "ACCEPT", confirmed: true, revision, candidate: { content } });
    const saved = await call(userId, "POST", "/memory", { companyId: own.companyId, type: "SEMANTIC", content, captureRevision: allow.body.revision });
    expect(saved.status).toBe(201);
    return saved.body.memoryId as string;
  };
  const hasVector = async (id: string) => await db.memoryEmbedding.count({ where: { memoryItemId: id } }) === 1;
  const approve = (...ids: string[]) => db.memoryItem.updateMany({ where: { id: { in: ids } }, data: { status: "APPROVED" } });
  /** A correction through the route; `text` that names an earlier version brings that one back. */
  const edit = async (userId: string, id: string, text: string) => {
    vi.stubEnv("MEMORY_SAVED_EDIT", "true");
    vi.stubEnv("MEMORY_EDIT_RECOVERY", "true");
    const now = await db.memoryItem.findUniqueOrThrow({ where: { id } });
    const before = await db.memoryItem.findFirst({ where: { id: text, companyId: own.companyId } });
    const answer = await call(userId, "POST", `/memory/${id}/edit`, { version: "memory-edit.v1", companyId: own.companyId, confirmed: true,
      updatedAt: now.updatedAt.toISOString(), ...(before
        ? { action: "RESTORE", previousId: before.id, previousUpdatedAt: before.updatedAt.toISOString() } : { action: "PROPOSE", content: text }) });
    expect(answer.status).toBe(200);
    return answer.body.candidateId as string;
  };
  /** The approval of a correction: it takes the place of the entry. */
  const accept = async (id: string, by: string) => {
    await db.memoryItem.update({ where: { id }, data: { status: "DEPRECATED" } });
    await db.memoryItem.update({ where: { id: by }, data: { status: "APPROVED", promotedAt: new Date() } });
  };
  /** Long enough for the vector that is made after the answer, had there been a key. */
  const settle = () => new Promise(r => setTimeout(r, 300));

  it("without a key sends nothing with the server's, saves, and answers with text search that says so", async () => {
    const id = await save(alice, "Parcels ship on Tuesday");
    await settle();
    await approve(id);
    for (const mode of [undefined, "hybrid"]) {
      const found = await search(alice, "parcels", mode);
      expect(found).toMatchObject({ status: 200, disabled: "true", body: [{ id, similarity: 0 }] });
    }
    expect((await call(alice, "POST", "/memory/consolidate", {})).body).toMatchObject({ embeddingsGenerated: 0 });
    expect(sent).toEqual([]);
    expect(await hasVector(id)).toBe(false);
  });

  it("uses each person's own key for their own words only", async () => {
    await setKey(alice, "alice-key");
    const hers = await save(alice, "Parcels ship on Tuesday");
    await vi.waitFor(async () => expect(await hasVector(hers)).toBe(true));
    const his = await save(bob, "Invoices go out monthly");
    await settle();
    expect(sent).toEqual([["alice-key", "Parcels ship on Tuesday"]]);
    expect(await hasVector(his)).toBe(false);
    await approve(hers, his);

    // Bob has no key: text only. Alice's key is not his.
    expect(await search(bob, "when does it arrive")).toMatchObject({ status: 200, disabled: "true", body: [] });
    expect(await search(alice, "when does it arrive")).toMatchObject({ status: 200, disabled: null, body: [{ id: hers }] });
    expect(sent.slice(1)).toEqual([["alice-key", "when does it arrive"]]);

    await setKey(bob, "bob-key");
    await search(bob, "money");
    expect(sent.slice(2)).toEqual([["bob-key", "money"]]);
  });

  it("a consolidation gives a vector to the starter's own memories, never to another member's or to one without an author", async () => {
    const [hers, his] = [await save(alice, "Parcels ship on Tuesday"), await save(bob, "Invoices go out monthly")];
    const nobody = (await db.memoryItem.create({ data: { companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", content: "Older note" } })).id;
    const corrected = await edit(alice, nobody, "Corrected note");
    const other = (await db.memoryItem.create({ data: { companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", content: "Another old note" } })).id;
    const correctedByBob = await edit(bob, other, "Bob's correction");
    await settle();
    await setKey(alice, "alice-key");
    expect((await call(alice, "POST", "/memory/consolidate", {})).body).toMatchObject({ embeddingsGenerated: 2 });
    expect([...sent].sort()).toEqual([["alice-key", "Corrected note"], ["alice-key", "Parcels ship on Tuesday"]]);
    expect(await Promise.all([hers, corrected, his, nobody, correctedByBob].map(hasVector))).toEqual([true, true, false, false, false]);
  });

  it("bringing back an earlier version makes nobody its author: only the writer's key goes with that text", async () => {
    const [bobs, hers] = [await save(bob, "Bob wrote this"), await save(alice, "Alice wrote this")];
    await settle();
    await approve(bobs, hers);
    const restored: string[] = [];
    for (const first of [bobs, hers]) {
      const changed = await edit(alice, first, `Changed by Alice ${first}`);
      await accept(first, changed);
      restored.push(await edit(alice, changed, first));
      await accept(changed, restored.at(-1)!);
    }
    await setKey(alice, "alice-key");
    expect((await call(alice, "POST", "/memory/consolidate", {})).body).toMatchObject({ embeddingsGenerated: 1 });
    expect(sent).toEqual([["alice-key", "Alice wrote this"]]);
    await setKey(bob, "bob-key");
    await call(bob, "POST", "/memory/consolidate", {});
    expect(sent.slice(1)).toEqual([["bob-key", "Bob wrote this"]]);
    expect(await Promise.all(restored.map(hasVector))).toEqual([true, true]);
  });

  it("finds the person's own texts among many long ones in time that grows with their number, not its square", async () => {
    const mine = await save(alice, "The one without a vector");
    await settle();
    // 10,000 memories of 1,600 characters with the same beginning: Alice's half has vectors, Bob's has none.
    // Not approved yet, so that the step that links approved ones does not count into the time.
    const [c, n] = [own.companyId, 10_000];
    await db.$executeRaw`INSERT INTO memory_items (id, company_id, type, status, content, updated_at)
      SELECT ${c} || '-' || g, ${c}, 'SEMANTIC', 'CANDIDATE', repeat('the same beginning  ', 80) || g, now() FROM generate_series(1, ${n}::int) g`;
    await db.$executeRaw`INSERT INTO activity_log (id, tenant_id, actor, action, resource, resource_id)
      SELECT ${c} || '-' || g, ${own.tenantId}, CASE WHEN g % 2 = 0 THEN ${alice} ELSE ${bob} END, 'memory.create', 'memory', ${c} || '-' || g
      FROM generate_series(1, ${n}::int) g`;
    await db.$executeRaw`INSERT INTO memory_embeddings (id, memory_item_id, embedding_v2)
      SELECT ${c} || '-' || g, ${c} || '-' || g, ('[' || repeat('0.1,', 1023) || '0.1]')::vector FROM generate_series(2, ${n}::int, 2) g`;
    await setKey(alice, "alice-key");
    const { runConsolidation } = await import("@ai-company-os/memory");
    const { tenantTx } = await import("../../lib/db");
    for (const known of [false, true]) {
      // Also before the planner has counted the new rows.
      if (known) for (const table of ["memory_items", "activity_log", "memory_embeddings"]) await db.$executeRawUnsafe(`ANALYZE ${table}`);
      const started = Date.now();
      const done = await inTenant(() => runConsolidation(own.tenantId, fn => tenantTx(fn as never) as never, { userId: alice, keyFor: async () => "alice-key" }));
      expect(done.embeddingsGenerated).toBe(known ? 0 : 1);
      // Compared row by row this takes more than ten seconds.
      expect(Date.now() - started).toBeLessThan(3_000);
    }
    expect(sent).toEqual([["alice-key", "The one without a vector"]]);
    expect(await hasVector(mine)).toBe(true);
  }, 60_000);

  it("gives no key after it was removed, without AI consent, for another team, another tenant or with the switch off", async () => {
    const key = (userId: string, companyId = own.companyId, tenantId = own.tenantId) =>
      inTenant(() => service.ownMemoryKey({ tenantId, userId }, companyId));
    await setKey(alice, "alice-key");
    expect(await key(alice)).toBe("alice-key");
    expect(await key(bob)).toBeUndefined();

    const other = await db.company.create({ data: { tenantId: own.tenantId, name: "Other", slug: randomUUID(), status: "ACTIVE" } });
    await db.companyMember.create({ data: { tenantId: own.tenantId, companyId: other.id, userId: alice, role: "OWNER" } });
    expect(await key(alice, other.id)).toBeUndefined();
    const foreign = await seedTenant(db, "own-key-foreign");
    tenants.push(foreign.tenantId);
    expect(await key(alice, foreign.companyId)).toBeUndefined();
    expect(await key(alice, own.companyId, foreign.tenantId)).toBeUndefined();

    vi.stubEnv("MEMBER_PROVIDER_KEYS", "false");
    expect(await key(alice)).toBeUndefined();
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");

    await db.user.update({ where: { id: alice }, data: { aiConsentAt: null } });
    expect(await key(alice)).toBeUndefined();
    await db.user.update({ where: { id: alice }, data: { aiConsentAt: new Date() } });
    await db.company.update({ where: { id: own.companyId }, data: { status: "PAUSED" } });
    expect(await key(alice)).toBeUndefined();
    await db.company.update({ where: { id: own.companyId }, data: { status: "ACTIVE" } });
    expect(await key(alice)).toBe("alice-key");

    // A ciphertext moved from another member does not open.
    await setKey(bob, "bob-key");
    const rows = await db.memberProviderKey.findMany({ where: { tenantId: own.tenantId }, include: { membership: true } });
    const [a, b] = [alice, bob].map(u => rows.find(r => r.membership.userId === u)!);
    await db.memberProviderKey.updateMany({ where: { tenantId: own.tenantId, membershipId: a!.membershipId }, data: { ciphertext: b!.ciphertext } });
    expect(await key(alice)).toBeUndefined();

    expect((await call(bob, "DELETE", `/keys/${own.companyId}/VOYAGE`)).status).toBe(204);
    expect(await key(bob)).toBeUndefined();
  });

  it("is listed for its owner, and no run can be paid, quoted or signed with it", async () => {
    await setKey(alice, "alice-key");
    expect((await call(alice, "GET", `/keys/${own.companyId}`)).body).toEqual({ providers: ["VOYAGE"] });
    expect(service.MEMBER_PROVIDERS).not.toContain("VOYAGE");
    const run = await db.run.create({ data: { pipelineId: own.pipelineId, status: "RUNNING", tenantId: own.tenantId, ownerUserId: alice, workspaceId: own.companyId } });
    const handoff = vi.fn();
    await expect(inTenant(() => service.useRunOwnerProviderKey({ tenantId: own.tenantId, runId: run.id, provider: "VOYAGE" as never }, handoff)))
      .rejects.toThrow("Member credential unavailable");
    expect(handoff).not.toHaveBeenCalled();

    const { tenantProviderRisks } = await import("../../modules/spend-cap/run-cost-consent");
    const before = await inTenant(() => tenantProviderRisks(own.tenantId));
    await call(alice, "DELETE", `/keys/${own.companyId}/VOYAGE`);
    expect(before).toEqual(await inTenant(() => tenantProviderRisks(own.tenantId)));
    await setKey(alice, "alice-key");
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const { loadModels } = await import("../../modules/pipeline/ordered-review-content");
    expect((await inTenant(() => loadModels(db as never, own.tenantId, own.companyId, null, alice))).ownerKeys).toEqual([]);
  });
});
