import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _r: unknown, next: () => void) => next() }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("allows one author edit per revision without disclosing or replaying text", async () => {
  const key = randomUUID();
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  const { runRouter } = await import("../router");
  const { errorHandler } = await import("../../../middleware/error");
  const { redis } = await import("../../../lib/redis");
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/runs", runRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const seed = await seedTenant(db, "chat");
    const { tenantId } = seed;
    tenants.push(tenantId);
    const foreign = await seedTenant(db, "foreign");
    tenants.push(foreign.tenantId);
    const runId = await seedRun(db, seed, "RUNNING");
    const otherRun = await seedRun(db, seed, "COMPLETED");
    const author = randomUUID(), peer = randomUUID(), outsider = randomUUID();
    for (const id of [author, peer, outsider]) {
      await db.user.create({ data: { id, tenantId: id === outsider ? foreign.tenantId : tenantId, email: id + "@example.invalid" } });
      if (id !== outsider) await db.companyMember.create({ data: { tenantId, companyId: seed.companyId, userId: id } });
    }
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/runs/";
    const client = (userId: string) => {
      const token = jwt.sign({ userId, tenantId: userId === outsider ? foreign.tenantId : tenantId, role: "OWNER", jti: randomUUID() }, key);
      return async (method: string, body?: unknown, id = "", run = runId) => {
        const res = await fetch(base + run + "/chat" + (id ? "/" + id : ""), {
          method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
      };
    };
    const a = client(author), b = client(author);
    const sent = await a("POST", { content: "original" });
    expect(sent.status).toBe(201);
    const id = sent.body.message.id;
    const edit = { revision: 1, content: "first" };
    for (const c of [a, b]) expect((await c("GET")).body.messages[0]).toMatchObject({ id, revision: 1, mine: true });
    const race = await Promise.all([a("PATCH", edit, id), b("PATCH", { ...edit, content: "second" }, id)]);
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    expect(race.find(r => r.status === 409)?.body).toEqual({ code: "chat_conflict", error: expect.any(String) });
    const winner = race[0].status === 200 ? "first" : "second";
    const read = (await client(peer)("GET")).body.messages[0];
    expect(read).toEqual({ id, revision: 2, content: winner, mine: false, role: "USER", createdAt: expect.any(String) });
    const hidden = { status: 404, body: { error: "Message not found" } };
    expect(await client(peer)("PATCH", edit, id)).toEqual(hidden);
    const current = { revision: 2, content: "unauthorized" };
    expect(await client(peer)("PATCH", current, id)).toEqual(hidden);
    expect(await client(outsider)("PATCH", current, id)).toEqual(hidden);
    expect((await client(outsider)("GET")).status).toBe(404);
    expect(await a("PATCH", current, id, otherRun)).toEqual(hidden);
    for (const body of [{ content: "x" }, { ...edit, revision: "2" }, { ...edit, authorUserId: peer }, { revision: 2, content: "password=syntheticvalue" }]) {
      expect((await a("PATCH", body, id)).status).toBe(400);
    }
    expect((await a("GET")).body.messages[0]).toMatchObject({ id, revision: 2, content: winner });
    const logs = await db.activityLog.findMany({ where: { tenantId, resourceId: runId, action: "run.chat.edit" } });
    expect(logs.map(l => l.details)).toEqual([{ messageId: id, revision: 2 }]);
    expect(await b("PATCH", { revision: 2, content: "resolved" }, id)).toEqual({ status: 200, body: { messageId: id, revision: 3 } });
    expect(await db.steeringMessage.findMany({ where: { runId }, select: { content: true } })).toEqual([{ content: "original" }]);
    await db.user.delete({ where: { id: author } });
    expect([401, 403]).toContain((await a("PATCH", edit, id)).status);
  } finally {
    server.close();
    redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllEnvs();
  }
}, 30000);
