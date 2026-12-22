import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

it.skipIf(!hasTestDb || !redisUrl)("EKP-05: versioned company defaults guard real tool execution and survive stale sessions", async () => {
  vi.stubEnv("JWT_SECRET", randomUUID());
  vi.stubEnv("REDIS_URL", redisUrl);
  const { companyRouter } = await import("../../modules/company/router");
  const { issueTokenPair } = await import("../../modules/auth/auth.service");
  const { errorHandler } = await import("../../middleware/error");
  const { redis } = await import("../../lib/redis");
  const { prisma } = await import("../../lib/db");
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/companies", companyRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { tenantId, companyId } = await seedTenant(db, "team-defaults");
    tenants.push(tenantId);
    const owner = randomUUID();
    const member = randomUUID();
    for (const id of [owner, member]) {
      const role = id === owner ? "OWNER" : "MEMBER";
      await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role } });
      await db.companyMember.create({ data: { tenantId, userId: id, companyId, role } });
    }
    const login = (userId: string) => issueTokenPair(
      { tenantId, userId, role: userId === owner ? "OWNER" : "MEMBER" }, { pushSessionId: null },
    );
    const admin = await login(owner);
    const request = async (token: string, path: string, status = 200, method = "GET", body?: object) => {
      const response = await fetch(base + path, {
        method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      expect(response.status, `${method} ${path}`).toBe(status);
      return data;
    };
    const path = `/companies/${companyId}/team-defaults`;
    await request(admin.token, path, 404);
    vi.stubEnv("TEAM_APPROVAL_DEFAULTS", "true");
    const save = (floor: string | null, revision: string, status = 200) =>
      request(admin.token, path, status, "PUT", { tenantId, revision, floor });
    const read = () => request(admin.token, path);
    expect(await read()).toMatchObject({ floor: null, revision: "initial" });
    await request((await login(member)).token, path, 403, "PUT", { tenantId, revision: "initial", floor: "BALANCED" });
    await request(admin.token, path, 404, "PUT", { tenantId: "foreign", revision: "initial", floor: "BALANCED" });
    const first = await save("SUPERVISED", "initial");
    expect(await read()).toEqual(first);
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { registerTool } = await import("../../modules/agent/registry");
    const handler = vi.fn(async () => "ok");
    registerTool({ name: "team_probe", description: "test", inputSchema: {}, handler,
      meta: { riskLevel: "medium", requiresApproval: false } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    const call = (autonomy: "AUTONOMOUS" | "SUPERVISED") =>
      runWithTenant(tenantId, () => executeTool("team_probe", {}, { tenantId, companyId, autonomy }));
    // A separate worker may have no administration flag. Persisted floors still apply.
    vi.stubEnv("TEAM_APPROVAL_DEFAULTS", "false");
    expect(await call("AUTONOMOUS")).toMatchObject({ status: "FAILED", error: expect.stringContaining("requires approval") });
    vi.stubEnv("TEAM_APPROVAL_DEFAULTS", "true");
    await save(null, "initial", 409);
    const where = { tenantId, userId: owner, companyId };
    let pending!: Promise<unknown>;
    await db.$transaction(async tx => {
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid FROM companies WHERE tenant_id = ${tenantId} AND id = ${companyId} FOR UPDATE`;
      pending = save(null, first.revision, 403);
      await vi.waitFor(async () => {
        // Poll outside tx: PostgreSQL caches pg_stat_activity until the transaction ends, so tx would never
        // see a connection the PUT opens after the first poll; the wait then expired and the PUT returned 200.
        const blocked = await db.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_stat_activity WHERE ${holder.pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
        expect(blocked[0].waiting).toBe(true);
      }, { timeout: 30_000 }); // the PUT must first authenticate and reach the row lock
      await tx.companyMember.updateMany({ where, data: { role: "MEMBER" } });
    }, { timeout: 60_000, maxWait: 30_000 }); // Prisma's 5 s interactive-transaction default would close it while we wait for the PUT
    await pending;
    expect(await read()).toEqual(first);
    await db.companyMember.updateMany({ where, data: { role: "OWNER" } });
    await db.user.updateMany({ where: { tenantId, id: owner }, data: { role: "MEMBER" } });
    await save(null, first.revision, 403);
    await db.user.updateMany({ where: { tenantId, id: owner }, data: { role: "OWNER" } });
    const second = await save("BALANCED", first.revision);
    expect(await call("SUPERVISED")).toMatchObject({ status: "FAILED", error: expect.stringContaining("requires approval") });
    expect(handler).not.toHaveBeenCalled();
    await save(null, second.revision);
    await save("BALANCED", "initial", 409);
    expect((await read()).floor).toBeNull();
    await call("AUTONOMOUS");
    expect(handler).toHaveBeenCalledOnce();
    await db.companyMember.deleteMany({ where });
    await request(admin.token, path, 404);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    vi.unstubAllEnvs();
    await dropTenants(db, tenants);
    await Promise.all([prisma.$disconnect(), db.$disconnect()]);
  }
}, 90_000);
