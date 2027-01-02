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
  const vectorOnly = randomUUID();
  const textOnly = randomUUID();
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
    vi.stubEnv("VOYAGE_API_KEY", "a-key-of-the-server");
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
        { id: vectorOnly, companyId: own.companyId, confidence: 0.85, content: "delivery schedule" },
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
          { id: textOnly, companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", confidence: 0.85, content: query + " details" },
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

  const record = async (memory: { id: string; content: string; companyId: string; type: string }, pipelineId: string, failed = false) => {
    const run = await db.run.create({ data: { pipelineId, status: failed ? "FAILED" : "COMPLETED" } });
    const step = await db.runStep.create({ data: {
      runId: run.id, name: "recall", stepIndex: 0, reasoning: "test recall", status: "COMPLETED",
    } });
    await db.toolCall.create({ data: {
      runStepId: step.id, toolName: "recall_memory", input: { companyId: memory.companyId },
      status: "COMPLETED", output: { results: [{ id: memory.id, content: memory.content, type: memory.type }] },
    } });
  };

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

  it("SOH-07 serializes proposals, withdrawal and consent against the exact saved revision", async () => {
    const { tenantId, companyId } = own;
    const owner = randomUUID();
    const peer = randomUUID();
    for (const id of [owner, peer]) {
      await db.user.create({ data: { id, tenantId, role: "ADMIN", email: id + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: id, role: "OWNER" } });
    }
    const saved = await db.memoryItem.create({
      data: { companyId, type: "SEMANTIC", status: "APPROVED", content: "original approved" },
    });
    const send = (id: string, path: string, body: object, actor = owner) =>
      http(url.replace("/search", "/" + id + "/" + path), {
        method: "POST", body: JSON.stringify({ companyId, ...body }),
        headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "OWNER" }, key), "Content-Type": "application/json" },
      });
    const edit = (body: object, actor = owner) =>
      send(saved.id, "edit", { confirmed: true, version: "memory-edit.v1", ...body }, actor);
    const proposal = { action: "PROPOSE", content: "new synthetic text", updatedAt: saved.updatedAt.toISOString() };
    const read = (id: string) => db.memoryItem.findUniqueOrThrow({ where: { id } });
    const undo = (candidateId: string, actor = owner) => edit({ action: "UNDO", candidateId }, actor);
    vi.stubEnv("MEMORY_SAVED_EDIT", "false");
    expect((await edit(proposal)).status).toBe(404);
    vi.stubEnv("MEMORY_SAVED_EDIT", "true");
    vi.stubEnv("MEMORY_CONSENT", "true");
    try {
      expect((await edit(proposal, userId)).status).toBe(403);
      expect((await edit({ ...proposal, companyId: foreign.companyId })).status).toBe(404);
      expect((await edit({ ...proposal, confirmed: false })).status).toBe(400);
      expect((await edit({ ...proposal, content: " " })).status).toBe(400);
      expect((await edit({ ...proposal, updatedAt: new Date(0).toISOString() })).status).toBe(409);
      const race = await Promise.all([edit(proposal), edit(proposal)]);
      expect(race.map(r => r.status).sort()).toEqual([200, 409]);
      const { candidateId } = await race.find(r => r.ok)!.json() as { candidateId: string };
      expect(await read(saved.id)).toEqual(saved);
      expect((await undo(candidateId, peer)).status).toBe(409);
      const member = { tenantId, companyId, userId: owner };
      await db.companyMember.updateMany({ where: member, data: { role: "MEMBER" } });
      expect((await undo(candidateId)).status).toBe(404);
      await db.companyMember.updateMany({ where: member, data: { role: "OWNER" } });
      expect(await (await undo(candidateId)).json()).toEqual({
        version: "memory-edit.v1", id: saved.id, candidateId, status: "DEPRECATED",
      });
      expect((await undo(candidateId)).status).toBe(409);
      expect(await read(saved.id)).toEqual(saved);
      const replacement = await (await edit(proposal)).json() as { candidateId: string };
      const next = replacement.candidateId;
      const consent = (body: object) => send(next, "consent", body);
      const preview = await (await consent({ action: "PREVIEW" })).json() as {
        review: string; expiresAtMs: number; version: string;
      };
      expect(preview).toMatchObject({ version: "memory-replacement.v1", replaces: { id: saved.id, updatedAt: proposal.updatedAt } });
      const decision = { confirmed: true, action: "APPROVE", version: preview.version, review: preview.review, expiresAtMs: preview.expiresAtMs };
      expect((await consent({ ...decision, version: "memory-consent.v1" })).status).toBe(409);
      expect((await consent(decision)).status).toBe(409);
      const sibling = await db.company.create({ data: { tenantId, name: "Other", slug: randomUUID() } });
      const pipeline = await db.pipeline.create({ data: { companyId: sibling.id, name: "Recall", steps: [] } });
      const copy = await db.memoryItem.create({ data: { companyId: sibling.id, type: "SEMANTIC", content: proposal.content } });
      await record(await read(next), own.pipelineId);
      await record(copy, pipeline.id);
      expect((await consent(decision)).status).toBe(200);
      expect((await undo(next)).status).toBe(409);
      expect((await read(saved.id)).status).toBe("DEPRECATED");
      expect((await read(next)).status).toBe("APPROVED");
      const logs = await db.activityLog.findMany({ where: { tenantId, actor: owner, resource: "memory" } });
      expect(logs).toHaveLength(4);
      expect(JSON.stringify(logs)).not.toContain(proposal.content);

      const parent = await read(next);
      const again = (actor: typeof owner) => send(next, "edit", {
        ...proposal, confirmed: true, version: "memory-edit.v1", content: "second proposal",
        updatedAt: parent.updatedAt.toISOString(),
      }, actor);
      const orphan = await (await again(owner)).json() as { candidateId: string };
      expect((await again(peer)).status).toBe(409);
      await db.companyMember.deleteMany({ where: member });
      expect((await again(peer)).status).toBe(200);
      expect((await read(orphan.candidateId)).status).toBe("DEPRECATED");
      expect(await read(next)).toEqual(parent);
      expect(await db.activityLog.count({
        where: { tenantId, actor: peer, resourceId: next, action: "memory.edit.orphaned" },
      })).toBe(1);
      expect(provider).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv("MEMORY_SAVED_EDIT", "false");
      vi.stubEnv("MEMORY_CONSENT", "false");
    }
  });

  it("SOH-07 recovers only own pending ids and restores a retired version through fresh consent", async () => {
    const { tenantId, companyId } = own;
    const owner = randomUUID();
    const peer = randomUUID();
    for (const id of [owner, peer]) {
      await db.user.create({ data: { id, tenantId, role: "ADMIN", email: id + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: id, role: "OWNER" } });
    }
    const previous = await db.memoryItem.create({ data: {
      companyId, status: "DEPRECATED", content: "historical exact text", type: "SEMANTIC", metadata: { hidden: true },
    } });
    const current = await db.memoryItem.create({ data: {
      companyId, status: "APPROVED", content: "current approved text", type: previous.type, promotedAt: new Date(),
      editParentId: previous.id, editParentAt: previous.updatedAt, editProposerId: owner,
    } });
    const version = "memory-edit.v1";
    const path = current.id + "/edit";
    const request = (route: string, actor: string, body?: object, scope = companyId, suffix = "") => {
      const headers = {
        Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "OWNER" }, key),
        "Content-Type": "application/json",
      };
      const endpoint = url.replace("/search", "/" + route);
      return body ? http(endpoint, { headers, method: "POST", body: JSON.stringify({ companyId: scope, ...body }) })
        : http(endpoint + "?companyId=" + scope + suffix, { headers });
    };
    const pending = "edits/pending";
    const restore = {
      version, action: "RESTORE", confirmed: true, updatedAt: current.updatedAt.toISOString(),
      previousId: previous.id, previousUpdatedAt: previous.updatedAt.toISOString(),
    };
    vi.stubEnv("MEMORY_SAVED_EDIT", "true");
    vi.stubEnv("MEMORY_CONSENT", "true");
    vi.stubEnv("MEMORY_EDIT_RECOVERY", "false");
    try {
      for (const route of [pending, path]) expect((await request(route, owner)).status).toBe(404);
      expect((await request(path, owner, restore)).status).toBe(404);
      vi.stubEnv("MEMORY_EDIT_RECOVERY", "true");
      expect((await request(pending, userId)).status).toBe(403);
      expect((await request(pending, owner, undefined, foreign.companyId)).status).toBe(404);
      expect((await request(path, peer)).status).toBe(404);
      expect((await request(path, peer, restore)).status).toBe(404);
      expect((await request(path, owner, { ...restore, content: "substitute" })).status).toBe(400);
      expect((await request(path, owner, { ...restore, previousId: match })).status).toBe(409);
      expect((await request(path, owner, { ...restore, previousUpdatedAt: new Date(0).toISOString() })).status).toBe(409);
      expect((await request(path, owner, { ...restore, updatedAt: new Date(0).toISOString() })).status).toBe(409);
      const preview = await request(path, owner);
      expect(preview.headers.get("cache-control")).toBe("private, no-store");
      expect(await preview.json()).toEqual({
        version, id: current.id, updatedAt: restore.updatedAt,
        previous: { id: previous.id, content: previous.content, updatedAt: restore.previousUpdatedAt },
      });
      // Simulate a lost response, then recover the proposal in a new request.
      expect((await request(path, owner, restore)).status).toBe(200);
      expect((await request(path, owner, restore)).status).toBe(409);
      expect(await (await request(pending, peer)).json()).toEqual({ version, items: [], nextCursor: null });
      const recovered = await (await request(pending, owner)).json() as { items: { candidateId: string }[] };
      const candidateId = recovered.items[0].candidateId;
      expect(recovered).toEqual({ version, items: [{ id: current.id, candidateId, status: "CANDIDATE" }], nextCursor: null });
      const read = (id: string) => db.memoryItem.findUniqueOrThrow({ where: { id } });
      expect(await read(current.id)).toEqual(current);
      const proposal = await read(candidateId);
      expect(proposal).toMatchObject({ content: previous.content, status: "CANDIDATE", metadata: {} });
      const route = candidateId + "/consent";
      const review = await (await request(route, owner, { action: "PREVIEW" })).json() as { review: string; expiresAtMs: number };
      const decision = {
        action: "APPROVE", version: "memory-replacement.v1", confirmed: true, review: review.review, expiresAtMs: review.expiresAtMs,
      };
      expect((await request(route, owner, decision)).status).toBe(409);
      const sibling = await db.company.create({ data: { tenantId, name: "Recovery", slug: randomUUID() } });
      const pipeline = await db.pipeline.create({ data: { companyId: sibling.id, name: "Recall", steps: [] } });
      await record(proposal, own.pipelineId);
      await record(await db.memoryItem.create({
        data: { companyId: sibling.id, type: proposal.type, content: proposal.content },
      }), pipeline.id);
      expect((await request(route, owner, decision)).status).toBe(200);
      expect((await request(path, owner, restore)).status).toBe(404);
      expect((await read(current.id)).status).toBe("DEPRECATED");
      expect(await read(previous.id)).toEqual(previous);
      expect(await read(candidateId)).toMatchObject({ status: "APPROVED", content: previous.content });
      expect(await (await request(pending, owner)).json()).toEqual({ version, items: [], nextCursor: null });
      const parents = Array.from({ length: 51 }, () => randomUUID());
      await db.memoryItem.createMany({ data: parents.map(id => ({
        id, companyId, type: "SEMANTIC" as const, status: "APPROVED" as const, content: "saved",
      })) });
      await db.memoryItem.createMany({ data: parents.map(editParentId => ({
        companyId, type: "SEMANTIC" as const, content: "pending", editParentId, editParentAt: new Date(), editProposerId: owner,
      })) });
      type Page = { items: { candidateId: string }[]; nextCursor: string | null };
      const first = await (await request(pending, owner)).json() as Page;
      expect(first.items).toHaveLength(50);
      expect(first.nextCursor).toBe(first.items[49].candidateId);
      const second = await (await request(pending, owner, undefined, companyId, "&cursor=" + first.nextCursor)).json() as Page;
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      expect(new Set([...first.items, ...second.items].map(row => row.candidateId)).size).toBe(51);
      await db.companyMember.deleteMany({ where: { tenantId, companyId, userId: owner } });
      expect((await request(pending, owner)).status).toBe(404);
      expect((await request(candidateId + "/edit", owner)).status).toBe(404);
      expect(provider).not.toHaveBeenCalled();
    } finally {
      for (const key of ["MEMORY_SAVED_EDIT", "MEMORY_EDIT_RECOVERY", "MEMORY_CONSENT"]) vi.stubEnv(key, "false");
    }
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

  it("returns the complete hybrid gold set once, scoped to the authenticated company", async () => {
    const input = { mode: "hybrid", minConfidence: 0.8, tenantId: foreign.tenantId };
    const response = await search(input);
    expect(response.status).toBe(200);
    const rows = await response.json() as Array<{ id: string; similarity: number }>;
    expect(rows.map(row => row.id).sort()).toEqual([match, vectorOnly, textOnly].sort());
    expect(rows[0].id).toBe(match);
    expect(rows[0].similarity).toBeCloseTo(1);
    expect(await (await search({ ...input, limit: 1 })).json()).toMatchObject([{ id: match }]);
    expect((await search({ ...input, companyId: foreign.companyId })).status).toBe(404);
    expect(provider).not.toHaveBeenCalled();
  });

  it("SOH-08 answers with the share of an agent role in every mode", async () => {
    const ids = async (input: object) => ((await (await search({ minConfidence: 0.8, ...input })).json()) as Array<{ id: string }>).map(row => row.id).sort();
    await db.memoryItem.updateMany({ where: { id: { in: [match, vectorOnly] } }, data: { roleLimited: true, agentRoles: ["writer"] } });
    try {
      expect(await ids({ mode: "hybrid", agentRole: "writer" })).toEqual([match, vectorOnly, textOnly].sort());
      for (const [mode, left] of [["hybrid", [textOnly]], ["text", [textOnly]], ["vector", []]]) expect(await ids({ mode, agentRole: "analyst" })).toEqual(left);
      expect((await search({ agentRole: " " })).status).toBe(400);
    } finally {
      await db.memoryItem.updateMany({ where: { id: { in: [match, vectorOnly] } }, data: { roleLimited: false, agentRoles: [] } });
    }
  });

  it("SOH-08 opens the setting of the roles to an owner, over the line", async () => {
    const { tenantId } = own;
    const { id: companyId } = await db.company.create({ data: { tenantId, name: "Roles", slug: randomUUID() } });
    await db.agent.create({ data: { companyId, name: "Ada", role: "writer", systemPrompt: "test" } });
    const { id } = await db.memoryItem.create({ data: { companyId, type: "SEMANTIC", content: "Synthetic note", status: "APPROVED" } });
    const owner = randomUUID();
    await db.user.create({ data: { id: owner, email: `${owner}@example.invalid`, tenantId, role: "OWNER" } });
    await db.companyMember.createMany({ data: [{ tenantId, companyId, userId: owner, role: "OWNER" }, { tenantId, companyId, userId, role: "MEMBER" }] });
    const at = `${url.replace("/search", "")}/${id}/roles`;
    const call = (who: string, role: string, body?: object) => http(body ? at : `${at}?companyId=${companyId}`, {
      headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId: who, role }, key), "Content-Type": "application/json" },
      ...(body && { method: "POST", body: JSON.stringify(body) }) });
    const change = { version: "memory-roles.v1", companyId, confirmed: true, from: null, to: ["writer"] };
    vi.stubEnv("MEMORY_SAVED_READ", "true");
    vi.stubEnv("MEMORY_ROLE_LIMIT", "true");
    try {
      for (const body of [undefined, change]) expect((await call(userId, "MEMBER", body)).status).toBe(403);
      const answer = await call(owner, "OWNER");
      expect([answer.status, answer.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
      expect(await answer.json()).toEqual({ version: change.version, id, roles: null, companyRoles: ["writer"] });
      expect(await (await call(owner, "OWNER", change)).json()).toEqual({ version: change.version, id, roles: ["writer"] });
      expect((await call(owner, "OWNER", change)).status).toBe(409);
      expect((await call(owner, "OWNER", { ...change, from: ["writer"], to: ["nobody"] })).status).toBe(400);
      vi.stubEnv("MEMORY_ROLE_LIMIT", "false");
      expect((await call(owner, "OWNER")).status).toBe(404);
    } finally {
      vi.stubEnv("MEMORY_SAVED_READ", "false");
      vi.stubEnv("MEMORY_ROLE_LIMIT", "false");
    }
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

  it.each(["vector", "hybrid"])("answers a %s search with text and says so when the person has no key and no test hash is enabled", async mode => {
    const before = await audits();
    // NODE_ENV=test alone opts in to hash embeddings. Change it only after app initialization.
    const previous = process.env.NODE_ENV;
    vi.stubEnv("NODE_ENV", "development");
    try {
      const response = await search({ mode });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-memory-search-disabled")).toBe("true");
      // The match only a vector could find is not in it.
      const found = await response.json() as Array<{ id: string; similarity: number }>;
      expect(found.map(r => r.id)).toEqual(expect.arrayContaining([match, textOnly]));
      expect(found.map(r => r.id)).not.toContain(vectorOnly);
      expect(found.every(r => r.similarity === 0)).toBe(true);
      expect(provider).not.toHaveBeenCalled();
      const after = await audits();
      expect(after).toHaveLength(before.length + 1);
      expect(after).toContainEqual({ details: expect.objectContaining({ mode: "text", resultCount: found.length }) });
    } finally {
      vi.stubEnv("NODE_ENV", previous);
    }
  });
});
