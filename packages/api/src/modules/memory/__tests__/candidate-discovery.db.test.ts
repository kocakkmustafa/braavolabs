import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("discovers ordinary candidates and binds both previews to locked DB time", async () => {
  const http = globalThis.fetch;
  const outbound = vi.fn(async () => { throw new Error("Unexpected provider request"); });
  const key = randomUUID();
  vi.stubGlobal("fetch", outbound);
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("MEMORY_SAVED_EDIT", "true");
  vi.stubEnv("MEMORY_CONSENT", "false");
  const { memoryRouter } = await import("../router");
  const { errorHandler } = await import("../../../middleware/error");
  const { redis } = await import("../../../lib/redis");
  const { prisma } = await import("../../../lib/db");
  const db = makeClient();
  const server = express().use(express.json(), memoryRouter, errorHandler).listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const { tenantId, companyId } = await seedTenant(db, "discover");
    tenants.push(tenantId);
    const foreign = await seedTenant(db, "other");
    tenants.push(foreign.tenantId);
    const userId = randomUUID();
    const peer = randomUUID();
    await db.user.createMany({ data: [userId, peer].map(id => ({
      id, tenantId, role: "ADMIN" as const, email: id + "@example.invalid",
    })) });
    const member = { tenantId, companyId, userId };
    await db.companyMember.create({ data: { ...member, role: "OWNER" } });
    const content = "synthetic private content";
    const row = { companyId, type: "SEMANTIC" as const, content, metadata: { private: "hidden" } };
    const parent = await db.memoryItem.create({ data: { ...row, status: "APPROVED" } });
    const edit = await db.memoryItem.create({ data: {
      ...row, editParentId: parent.id, editParentAt: parent.updatedAt, editProposerId: userId,
    } });
    await db.memoryItem.create({ data: { ...row, status: "DEPRECATED" } });
    await db.memoryItem.create({ data: { ...row, companyId: foreign.companyId } });
    const ids = Array.from({ length: 51 }, () => randomUUID()).sort();
    await db.memoryItem.createMany({ data: ids.map(id => ({ ...row, id })) });
    const call = (path: string, actor = userId, body?: object) => http(base + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "OWNER" }, key),
        "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify({ companyId, ...body }) }),
    });
    const list = "/candidates/pending?companyId=" + companyId;
    expect((await call(list)).status).toBe(404);
    vi.stubEnv("MEMORY_CONSENT", "true");
    expect((await call(list, peer)).status).toBe(404);
    expect((await call("/candidates/pending?companyId=" + foreign.companyId)).status).toBe(404);
    expect((await call(list + "&userId=" + peer)).status).toBe(400);
    const first = await call(list);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.json()).toEqual({
      version: "memory-candidates.v1", items: ids.slice(0, 50).map(id => ({ id })), nextCursor: ids[49],
    });
    const next = list + "&cursor=" + ids[49];
    expect(await (await call(next)).json()).toEqual({
      version: "memory-candidates.v1", items: [{ id: ids[50] }], nextCursor: null,
    });
    const stamp = async () => (await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`)[0].now.getTime();
    const preview = async (id: string, version: string) => {
      const before = await stamp();
      const response = await call("/" + id + "/consent", userId, { action: "PREVIEW" });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const data = await response.json() as {
        version: string; serverNowMs: number; expiresAtMs: number; review: string;
      };
      expect(data.version).toBe(version);
      expect(data.serverNowMs).toBeGreaterThanOrEqual(before);
      expect(data.serverNowMs).toBeLessThanOrEqual(await stamp());
      expect(data.expiresAtMs - data.serverNowMs).toBe(300000);
      return { version, expiresAtMs: data.expiresAtMs, review: data.review, confirmed: true, action: "REJECT" };
    };
    const legacy = await preview(ids[0], "memory-consent.v1");
    const replacement = await preview(edit.id, "memory-replacement.v1");
    const decision = "/" + ids[0] + "/consent";
    expect((await call(decision, userId, { ...legacy, serverNowMs: 1 })).status).toBe(400);
    expect((await call(decision, userId, { ...legacy, version: "memory-consent.v0" })).status).toBe(400);
    await db.companyMember.updateMany({ where: member, data: { role: "MEMBER" } });
    expect((await call("/" + edit.id + "/consent", userId, replacement)).status).toBe(404);
    expect((await call(decision, userId, legacy)).status).toBe(200);
    const outstanding = await preview(ids[1], "memory-consent.v1");
    await db.companyMember.deleteMany({ where: member });
    expect((await call(next)).status).toBe(404);
    expect((await call("/" + ids[1] + "/consent", userId, outstanding)).status).toBe(404);
    await db.companyMember.create({ data: member });
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect((await call(list)).status).toBe(403);
    expect(outbound).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
  }
}, 30000);
