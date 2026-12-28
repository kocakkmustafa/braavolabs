import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

it.skipIf(!hasTestDb || !redisUrl)("EKP-10: removal follows the company, even across token rotation and account exit", async () => {
  vi.stubEnv("JWT_SECRET", randomUUID());
  vi.stubEnv("REDIS_URL", redisUrl);
  const { companyRouter } = await import("../../modules/company/router");
  const { userRouter } = await import("../../modules/user/user.router");
  const { authRouter } = await import("../../modules/auth/auth.router");
  const { issueTokenPair } = await import("../../modules/auth/auth.service");
  const { errorHandler } = await import("../../middleware/error");
  const { redis } = await import("../../lib/redis");
  const { prisma } = await import("../../lib/db");
  // Only the per-address counter of this route: other files count in the same Redis at the same time.
  const counted = await redis.keys("rl:refresh:*");
  if (counted.length) await redis.del(...counted);
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/companies", companyRouter);
  app.use("/users", userRouter);
  app.use("/auth", authRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { tenantId, companyId } = await seedTenant(db, "exit");
    tenants.push(tenantId);
    const other = await db.company.create({ data: { tenantId, name: "Other", slug: randomUUID() } });
    const owner = randomUUID();
    const member = randomUUID();
    const peer = randomUUID();
    for (const id of [owner, member, peer]) {
      const role = id === owner ? "OWNER" : "MEMBER";
      await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role } });
      await db.companyMember.create({ data: { tenantId, userId: id, companyId, role } });
    }
    await db.companyMember.createMany({
      data: [owner, member].map(userId => ({ tenantId, userId, companyId: other.id, role: userId === owner ? "OWNER" as const : "MEMBER" as const })),
    });
    const login = (userId: string) => issueTokenPair(
      { tenantId, userId, role: userId === owner ? "OWNER" : "MEMBER" }, { pushSessionId: null },
    );
    const admin = await login(owner);
    // JWT timestamps have second precision. Issue the original pair in an earlier second.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 5000);
    const old = await login(member).finally(() => clock.mockRestore());
    const remaining = await login(peer);
    const request = async (token: string, path: string, status = 200, method = "GET", body?: object) => {
      const response = await fetch(base + path, {
        method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      expect(response.status, `${method} ${path}`).toBe(status);
      return data;
    };
    const company = `/companies/${companyId}`;
    const roster = company + "/members";
    const personal = "/users/me/export";
    expect((await request(old.token, company)).pipelines).toHaveLength(1);
    expect((await request(old.token, roster)).members).toHaveLength(3);
    expect((await request(old.token, personal)).companyMemberships).toHaveLength(2);
    await request(admin.token, roster + "/" + member, 200, "DELETE");
    const rotate = (refreshToken: string, status = 200) =>
      request(old.token, "/auth/refresh", status, "POST", { refreshToken });
    const fresh = await rotate(old.refreshToken);
    expect(fresh.token).not.toBe(old.token);
    for (const token of [old.token, fresh.token]) {
      await request(token, company, 404);
      await request(token, roster, 404);
      await request(token, company + "/agents", 404);
      expect(await request(token, "/companies")).toMatchObject([{ id: other.id }]);
      await request(token, "/companies/" + other.id);
      expect((await request(token, personal)).companyMemberships).toMatchObject([{ companyId: other.id }]);
    }
    expect((await request(remaining.token, roster)).members).toHaveLength(2);
    await request(remaining.token, company);
    await request(fresh.token, "/users/me", 200, "DELETE", { confirm: "DELETE" });
    await request(old.token, personal, 401);
    await request(fresh.token, personal, 401);
    await rotate(fresh.refreshToken, 401);
    await request(admin.token, company);
    expect((await request(admin.token, "/companies/" + other.id + "/members")).members).toHaveLength(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    vi.unstubAllEnvs();
    await dropTenants(db, tenants);
    await Promise.all([prisma.$disconnect(), db.$disconnect()]);
  }
}, 30_000);
