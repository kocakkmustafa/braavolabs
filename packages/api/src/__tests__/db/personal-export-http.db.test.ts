/** BRA-145: page the real export through Express, authentication, rate limits and Postgres. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

it.skipIf(!hasTestDb || !redisUrl)("BRA-145: two full activity pages cross a timestamp boundary without a third page", async () => {
  const key = randomUUID();
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", redisUrl);
  const { userRouter } = await import("../../modules/user/user.router");
  const { errorHandler } = await import("../../middleware/error");
  const { redis } = await import("../../lib/redis");
  const { prisma } = await import("../../lib/db");
  const db = makeClient();
  const app = express();
  app.use("/api/v1/users", express.json(), userRouter, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  const buckets: string[] = [];
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/users/me/export`;
    const { tenantId } = await seedTenant(db, "export-http");
    tenants.push(tenantId);
    const owner = randomUUID();
    const peer = randomUUID();
    await db.user.createMany({
      data: [owner, peer].map(id => ({ id, tenantId, email: `${id}@example.invalid`, role: "MEMBER" as const })),
    });
    // Older IDs sort higher. Comparing IDs alone would lose the entire last page.
    const rows = (prefix: string, createdAt: Date) => Array.from({ length: 1000 }, (_, i) => {
      const id = `${owner}-${prefix}-${String(999 - i).padStart(3, "0")}`;
      return { id, createdAt, tenantId, actor: owner, resource: "user", action: "user.update", resourceId: id };
    });
    const newer = rows("a", new Date("2025-02-01T00:00:00Z"));
    const older = rows("z", new Date("2025-01-01T00:00:00Z"));
    await db.activityLog.createMany({ data: [...older, ...newer] });

    const auth = (userId: string) => ({
      Authorization: `Bearer ${jwt.sign({ userId, tenantId, role: "MEMBER" }, key)}`,
    });
    const next = (cursor: string, userId?: string) => fetch(`${base}/page`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(userId ? auth(userId) : {}) },
      body: JSON.stringify({ cursor }),
    });
    const checkPage = async (response: Response, expected: typeof newer) => {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.has("content-disposition")).toBe(false);
      const body = await response.json();
      expect(body.profile.id).toBe(owner);
      expect(body.activity.map((row: { resourceId: string }) => row.resourceId)).toEqual(expected.map(row => row.id));
      return body.exportLimits;
    };
    buckets.push(`rl:user:export:${tenantId}:${owner}`, ...[owner, peer].map(id => `rl:auth:export-page:${tenantId}:${id}`));
    const audits = () => db.activityLog.findMany({
      where: { tenantId, action: "user.data_export" }, select: { actor: true },
    });
    const first = await fetch(`${base}?paged=1`, { headers: auth(owner) });
    const limits = await checkPage(first, newer);
    expect(limits).toEqual({ page: 1, perList: 1000, truncatedLists: ["activity"], nextCursor: expect.any(String) });
    expect(first.headers.get("x-ratelimit-remaining")).toBe("4");
    expect(await audits()).toEqual([{ actor: owner }]);
    expect((await next(limits.nextCursor)).status).toBe(401);
    expect((await next(limits.nextCursor, peer)).status).toBe(400);
    expect(await audits()).toEqual([{ actor: owner }]);

    const second = await next(limits.nextCursor, owner);
    expect(await checkPage(second, older)).toEqual({ page: 2, perList: 1000, truncatedLists: [], nextCursor: null });
    expect(second.headers.get("x-ratelimit-remaining")).toBe("19");
    // Each successful page logs one export. Neither new entry belongs on the continuation.
    expect(await audits()).toEqual([{ actor: owner }, { actor: owner }]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    const deadline = setTimeout(() => redis.disconnect(), 2000);
    try {
      if (buckets.length && redis.status === "ready") await redis.del(...buckets);
    } finally {
      clearTimeout(deadline);
      redis.disconnect();
      vi.unstubAllEnvs();
      await dropTenants(db, tenants);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
    }
  }
}, 30_000);
