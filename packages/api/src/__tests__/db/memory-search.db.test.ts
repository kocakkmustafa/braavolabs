/** E8: authenticated memory search through Express and PostgreSQL, with no provider traffic. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

describe.skipIf(!hasTestDb || !redisUrl)("memory search on PostgreSQL", () => {
  const key = randomUUID();
  const userId = randomUUID();
  const match = randomUUID();
  const literal = randomUUID();
  const query = "project timeline";
  const http = globalThis.fetch;
  const provider = vi.fn(async () => { throw new Error("Unexpected outbound request"); });
  let db: ReturnType<typeof makeClient>;
  let own: Seed;
  let foreign: Seed;
  let url: string;

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("VOYAGE_API_KEY", "");
    vi.stubEnv("MEMORY_ALLOW_HASH_EMBEDDING", "0");
    vi.stubGlobal("fetch", provider);
    const { memoryRouter } = await import("../../modules/memory/router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    const { generateEmbedding, storeEmbedding } = await import("@ai-company-os/memory");
    db = makeClient();
    const tenants: string[] = [];
    const app = express();
    app.use("/memory", express.json(), memoryRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    async function cleanup() {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => server.close(() => resolve()));
      redis.disconnect();
      await dropTenants(db, tenants);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
    }
    try {
      await once(server, "listening");
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/memory/search`;
      own = await seedTenant(db, "search-own");
      tenants.push(own.tenantId);
      foreign = await seedTenant(db, "search-foreign");
      tenants.push(foreign.tenantId);
      await db.user.create({ data: { id: userId, email: `${userId}@example.invalid`, tenantId: own.tenantId, role: "MEMBER" } });
      await db.companyMember.create({ data: { tenantId: own.tenantId, companyId: own.companyId, userId } });
      const sibling = await db.company.create({
        data: { tenantId: own.tenantId, name: "Sibling", slug: randomUUID() },
      });
      const rows = [
        { id: match, companyId: own.companyId, confidence: 0.9, content: query },
        { id: randomUUID(), companyId: own.companyId, confidence: 0.2, content: query },
        { id: randomUUID(), companyId: sibling.id, confidence: 1, content: query },
        { id: randomUUID(), companyId: foreign.companyId, confidence: 1, content: query },
      ];
      await db.memoryItem.createMany({ data: rows.map(row => ({ ...row, type: "SEMANTIC" as const, status: "APPROVED" as const })) });
      // This high-confidence row belongs to the right company but neither
      // contains the search text nor has an embedding.
      await db.memoryItem.create({
        data: { companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", confidence: 1, content: "unrelated" },
      });
      await db.memoryItem.createMany({
        data: [
          { id: literal, companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", confidence: 0.7, content: "Build_80% C:\\Work" },
          { id: randomUUID(), companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", confidence: 1, content: "BuildX800 C:Work" },
        ],
      });
      // The deterministic test embedding exercises the real pgvector comparison.
      const vector = await generateEmbedding(query);
      for (const row of rows) {
        await storeEmbedding(row.companyId === foreign.companyId ? foreign.tenantId : own.tenantId, row.id, vector, db);
      }
      return cleanup;
    } catch (err) {
      await cleanup();
      throw err;
    }
  }, 30_000);

  it("SOH-06 requires a fresh human review of the exact company candidate and only commits once", async () => {
    const admin = randomUUID();
    const peer = randomUUID();
    const { tenantId, companyId } = own;
    await db.user.createMany({ data: [admin, peer].map(id => ({
      id, tenantId, role: "ADMIN" as const, email: id + "@example.invalid",
    })) });
    const content = "synthetic consent candidate";
    const create = (company = companyId) => db.memoryItem.create({
      data: { companyId: company, type: "SEMANTIC", content, metadata: { private: "hidden" } },
    });
    const candidate = await create();
    const foreignItem = await create(foreign.companyId);
    const post = (id: string, body: object, actor = admin) => http(url.replace("/search", "/" + id + "/consent"), {
      method: "POST",
      headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "OWNER" }, key), "Content-Type": "application/json" },
      body: JSON.stringify({ companyId, ...body }),
    });
    const preview = { action: "PREVIEW" };
    const review = async (id: string) => {
      const res = await post(id, preview);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const data = await res.json() as { item: { id: string }; version: string; expiresAtMs: number; review: string };
      expect(data.item.id).toBe(id);
      expect(data.item).not.toHaveProperty("metadata");
      return { version: data.version, expiresAtMs: data.expiresAtMs, review: data.review, action: "APPROVE", confirmed: true };
    };
    vi.stubEnv("MEMORY_CONSENT", "false");
    expect((await post(candidate.id, preview)).status).toBe(404);
    vi.stubEnv("MEMORY_CONSENT", "true");
    try {
      expect((await post(candidate.id, preview, userId)).status).toBe(403);
      expect((await post(foreignItem.id, { ...preview, companyId: foreign.companyId })).status).toBe(404);
      expect((await post(candidate.id, preview)).status).toBe(404);
      await db.companyMember.createMany({ data: [admin, peer].map(userId => ({ tenantId, companyId, userId })) });
      const old = await review(candidate.id);
      expect((await post(candidate.id, old, peer)).status).toBe(409);
      expect((await post(candidate.id, { ...old, confirmed: false })).status).toBe(400);
      expect((await post(candidate.id, { ...old, expiresAtMs: 1 })).status).toBe(409);
      await db.memoryItem.update({ where: { id: candidate.id }, data: { content: "changed candidate" } });
      expect((await post(candidate.id, old)).status).toBe(409);
      const fresh = await review(candidate.id);
      const record = async (memory: typeof candidate, pipelineId: string, failed = false) => {
        const run = await db.run.create({ data: { pipelineId, status: failed ? "FAILED" : "COMPLETED" } });
        const step = await db.runStep.create({ data: {
          runId: run.id, name: "recall", stepIndex: 0, reasoning: "test recall", status: "COMPLETED",
        } });
        await db.toolCall.create({ data: {
          runStepId: step.id, toolName: "recall_memory", input: { companyId: memory.companyId },
          status: "COMPLETED", output: { results: [{ id: memory.id, content: memory.content, type: memory.type }] },
        } });
      };
      const current = await db.memoryItem.findUniqueOrThrow({ where: { id: candidate.id } });
      await record(current, own.pipelineId);
      await record(current, own.pipelineId);
      await record(await db.memoryItem.update({
        where: { id: foreignItem.id }, data: { content: current.content },
      }), foreign.pipelineId);
      const sibling = await db.company.create({ data: { tenantId, name: "Other", slug: randomUUID() } });
      const pipeline = await db.pipeline.create({ data: { companyId: sibling.id, name: "Recall", steps: [] } });
      const copy = await create(sibling.id);
      await record(copy, pipeline.id);
      const changed = await db.memoryItem.update({ where: { id: copy.id }, data: { content: current.content } });
      await record(changed, pipeline.id, true);
      expect((await post(candidate.id, fresh)).status).toBe(409);
      expect(await db.memoryItem.findUniqueOrThrow({ where: { id: candidate.id } })).toMatchObject({
        status: "CANDIDATE", promotedAt: null,
      });
      await record(changed, pipeline.id);
      // A sibling review already holding the opposite row must not deadlock us.
      await db.$transaction(async tx => {
        await tx.memoryItem.update({ where: { id: copy.id }, data: { confidence: 0.6 } });
        expect((await post(candidate.id, fresh)).status).toBe(409);
      });
      const race = await Promise.all([post(candidate.id, fresh), post(candidate.id, fresh)]);
      expect(race.map(r => r.status).sort()).toEqual([200, 404]);
      const saved = await db.memoryItem.findUniqueOrThrow({ where: { id: candidate.id } });
      expect(saved).toMatchObject({ status: "APPROVED", promotedAt: expect.any(Date) });
      const other = await create();
      expect((await post(other.id, fresh)).status).toBe(409);
      expect((await post(other.id, { ...await review(other.id), action: "REJECT" })).status).toBe(200);
      expect(await db.memoryItem.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ status: "DEPRECATED", promotedAt: null });
      const logs = await db.activityLog.findMany({ where: { tenantId, actor: admin, resource: "memory" } });
      expect(logs.map(r => r.action).sort()).toEqual(["memory.approved", "memory.rejected"]);
      expect(JSON.stringify(logs)).not.toMatch(/candidate|hidden/);
      expect(provider).not.toHaveBeenCalled();
    } finally { vi.stubEnv("MEMORY_CONSENT", "false"); }
  });

  it("SOH-08 scopes saved reads and writes to live members, including same-tenant revocation", async () => {
    const { tenantId } = own;
    const company = await db.company.create({ data: { tenantId, name: "Saved", slug: randomUUID() } });
    const companyId = company.id;
    const base = url.replace("/search", "");
    const headers = {
      Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "MEMBER" }, key),
      "Content-Type": "application/json",
    };
    const get = (path = "", scope = companyId, suffix = "") =>
      http(base + path + "?companyId=" + scope + suffix, { headers });
    const post = (path: string, data: object) =>
      http(base + path, { method: "POST", headers, body: JSON.stringify(data) });
    const items = Array.from({ length: 53 }, (_, i) => ({
      id: companyId + "-" + String(i).padStart(2, "0"), companyId, type: "SEMANTIC" as const,
      content: "Synthetic note", status: "APPROVED" as const, metadata: { hidden: true },
      updatedAt: new Date("2026-12-18T00:00:00Z"),
    }));
    await db.memoryItem.createMany({ data: items });
    const pending = await db.memoryItem.create({ data: { companyId, type: "SEMANTIC", content: "hidden" } });
    const retired = await db.memoryItem.create({ data: { companyId, type: "SEMANTIC", content: "hidden", status: "DEPRECATED" } });
    const id = items[52].id;
    const denied = async () => {
      expect((await get()).status).toBe(404);
      expect((await get("/" + id)).status).toBe(404);
      const related = await get("/" + id + "/related");
      expect(related.status).toBe(404);
      expect(await related.json()).toEqual(await (await get("/missing/related")).json());
      expect((await search({ companyId })).status).toBe(404);
      expect((await post("", { companyId, type: "SEMANTIC", content: "forbidden" })).status).toBe(404);
      const edge = (fromId: string) => post("/edges", { fromId, toId: items[0].id, relation: "supports" });
      const hidden = await edge(id);
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual(await (await edge("missing")).json());
      expect(await db.memoryItem.count({ where: { companyId } })).toBe(55);
      expect(await db.memoryEdge.count({ where: { fromId: id } })).toBe(0);
    };
    vi.stubEnv("MEMORY_SAVED_READ", "true");
    try {
      await denied();
      const membership = await db.companyMember.create({ data: { companyId, tenantId, userId } });
      const response = await get();
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const fields = (id: string) => ({ id, type: "SEMANTIC", content: "Synthetic note", updatedAt: "2026-12-18T00:00:00.000Z" });
      expect(await response.json()).toEqual(items.slice(3).reverse().map(item => fields(item.id)));
      expect(await (await get("/" + id)).json()).toEqual(fields(id));
      for (const other of [pending.id, retired.id, match]) expect((await get("/" + other)).status).toBe(404);
      expect((await get("", foreign.companyId)).status).toBe(404);
      expect((await get("", companyId, "&status=CANDIDATE")).status).toBe(400);
      expect(await (await search({ companyId, query: "hidden" })).json()).toEqual([]);
      expect((await post("/edges", { fromId: id, toId: match, relation: "supports" })).status).toBe(404);
      expect((await post("/consolidate", {})).status).toBe(403);
      await db.companyMember.update({ where: { id: membership.id }, data: { role: "OWNER" } });
      expect((await get("/" + id)).status).toBe(200);
      vi.stubEnv("MEMORY_SAVED_READ", "false");
      expect((await get("/" + id)).status).toBe(404);
      vi.stubEnv("MEMORY_SAVED_READ", "true");
      await db.companyMember.delete({ where: { id: membership.id } });
      await denied();
      expect(provider).not.toHaveBeenCalled();
    } finally { vi.stubEnv("MEMORY_SAVED_READ", "false"); }
  });

  function search(overrides: object) {
    const token = jwt.sign({ tenantId: own.tenantId, userId, role: "MEMBER" }, key);
    return http(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ companyId: own.companyId, query, mode: "text", ...overrides }),
    });
  }

  const audits = () => db.activityLog.findMany({
    where: { tenantId: own.tenantId, actor: userId, action: "memory.search" },
    select: { details: true },
  });

  it.each(["text", "vector"])("applies the inclusive decimal threshold and authenticates %s search", async mode => {
    const before = await audits();
    const response = await search({ mode, minConfidence: "0.9", limit: "10", tenantId: foreign.tenantId });
    expect(response.status).toBe(200);
    expect(response.headers.has("x-memory-search-disabled")).toBe(false);
    const results = await response.json() as Array<{ similarity: number }>;
    expect(results).toMatchObject([{ id: match, confidence: 0.9 }]);
    if (mode === "vector") expect(results[0].similarity).toBeCloseTo(1);
    const after = await audits();
    expect(after).toHaveLength(before.length + 1);
    expect(after).toContainEqual({ details: expect.objectContaining({ mode, resultCount: 1 }) });
    expect(provider).not.toHaveBeenCalled();
  });

  it.each(["%", "_", "\\", "build_80%", "c:\\work"])("treats %j as literal text before limiting results", async value => {
    const response = await search({ query: value, limit: 1 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([{ id: literal }]);
  });

  it("does not interpret a caller's backslash as an escape for an underscore", async () => {
    const response = await search({ query: "build\\_80%" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("rejects a foreign company before searching or recording an audit", async () => {
    const before = await audits();
    expect((await search({ companyId: foreign.companyId })).status).toBe(404);
    expect(await audits()).toHaveLength(before.length);
  });

  it.each([
    { limit: 1.5 }, { limit: true }, { limit: "0x10" }, { minConfidence: null },
    { minConfidence: [0.5] }, { companyId: " " }, { mode: "vector", query: "  " },
  ])("rejects malformed input without a search audit (%j)", async invalid => {
    const before = await audits();
    expect((await search(invalid)).status).toBe(400);
    expect(await audits()).toHaveLength(before.length);
  });

  it("reports disabled vector search even with indexed matches when neither provider nor test hash is enabled", async () => {
    const before = await audits();
    // NODE_ENV=test alone opts in to hash embeddings. Change it only after app initialization.
    const previous = process.env.NODE_ENV;
    vi.stubEnv("NODE_ENV", "development");
    try {
      const response = await search({ mode: "vector" });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-memory-search-disabled")).toBe("true");
      expect(await response.json()).toEqual([]);
      expect(provider).not.toHaveBeenCalled();
      expect(await audits()).toHaveLength(before.length);
    } finally {
      vi.stubEnv("NODE_ENV", previous);
    }
  });
});
