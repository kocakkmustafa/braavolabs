/**
 * The yes to crash reports on a real database: through the routes a person uses, and as the server reads it before a report.
 * Run as the schema owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

describe.skipIf(!hasTestDb || !redisUrl)("the yes to crash reports", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const key = randomUUID();
  const tenants: string[] = [];
  let server: Server;
  let base: string;
  let mayReport: typeof import("../../lib/crash-consent").mayReport;

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", redisUrl);
    const { userRouter } = await import("../../modules/user/user.router");
    const { errorHandler } = await import("../../middleware/error");
    ({ mayReport } = await import("../../lib/crash-consent"));
    const app = express();
    app.use("/api/v1/users", express.json(), userRouter, errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/users/me`;
  }, 60_000);
  afterAll(async () => {
    server.close();
    (await import("../../lib/redis")).redis.disconnect();
    vi.unstubAllEnvs();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function person(tenantId: string) {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "MEMBER" } });
    const call = async (method: string, path = "/crash-reports", body?: unknown) => {
      const answer = await fetch(base + path, {
        method, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt.sign({ userId, tenantId, role: "MEMBER" }, key)}` },
      });
      return { status: answer.status, cache: answer.headers.get("cache-control"), body: await answer.json() };
    };
    return { userId, tenantId, call, reports: async () => await mayReport({ req: { auth: { userId, tenantId } } as never }) };
  }

  it("is no until the person says yes, counts for that account only, and ends when it is taken back", async () => {
    const seed = await seedTenant(db, "crash-consent");
    const other = await seedTenant(db, "crash-consent-other");
    tenants.push(seed.tenantId, other.tenantId);
    const [ada, bob] = [await person(seed.tenantId), await person(seed.tenantId)];
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: ada.userId } });
    const job = async (tenantId = seed.tenantId) => await mayReport({ job: { data: { runId, tenantId } } });

    expect(await ada.call("GET")).toEqual({ status: 200, cache: "no-store", body: { granted: false } });
    expect([await ada.reports(), await job()]).toEqual([false, false]);

    const authority = async () => (await db.user.findUniqueOrThrow({ where: { id: ada.userId } })).authorityVersion;
    const before = await authority();
    for (const again of [1, 2]) expect((await ada.call("POST", "/crash-reports", { granted: true })).body, `time ${again}`).toEqual({ granted: true });
    expect((await ada.call("GET")).body).toEqual({ granted: true });
    expect([await ada.reports(), await job(), await bob.reports(), await job(other.tenantId)]).toEqual([true, true, false, false]);
    expect((await bob.call("GET")).body).toEqual({ granted: false });
    // A run without a tenant of its own belongs to the one of its company, like everywhere else.
    await db.run.update({ where: { id: runId }, data: { tenantId: null } });
    expect(await job()).toBe(true);
    expect((await ada.call("GET", "/export")).body.profile.crashReportsAt).toEqual(expect.any(String));

    expect((await ada.call("POST", "/crash-reports", { granted: false })).body).toEqual({ granted: false });
    expect([await ada.reports(), await job()]).toEqual([false, false]);
    expect((await ada.call("GET")).body).toEqual({ granted: false });
    // This choice ends no stored permission of the person, and both decisions are in the log once.
    expect(await authority()).toBe(before);
    const log = await db.activityLog.findMany({ where: { actor: ada.userId, resource: "user", action: { startsWith: "user.crash" } }, orderBy: { createdAt: "asc" } });
    expect(log.map((l) => l.action)).toEqual(["user.crash_reports_granted", "user.crash_reports_revoked"]);
  });

  it("takes nothing but a plain yes or no, and only from a signed-in person", async () => {
    const { tenantId } = await seedTenant(db, "crash-consent-form");
    tenants.push(tenantId);
    const ada = await person(tenantId);
    for (const body of [{}, { granted: "true" }, { granted: 1 }]) expect((await ada.call("POST", "/crash-reports", body)).status).toBe(400);
    for (const method of ["GET", "POST"]) expect((await fetch(`${base}/crash-reports`, { method })).status).toBe(401);
    expect(await db.crashReportConsent.count({ where: { tenantId } })).toBe(0);
  });

  it("goes with the account", async () => {
    const { tenantId } = await seedTenant(db, "crash-consent-erase");
    tenants.push(tenantId);
    const [ada, bob] = [await person(tenantId), await person(tenantId)];
    for (const p of [ada, bob]) await p.call("POST", "/crash-reports", { granted: true });
    await db.user.delete({ where: { id: ada.userId } });
    expect(await db.crashReportConsent.findMany({ where: { tenantId }, select: { userId: true } })).toEqual([{ userId: bob.userId }]);
    expect(await ada.reports()).toBe(false);
  });
});
