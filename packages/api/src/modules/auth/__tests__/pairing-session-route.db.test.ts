import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import jwt from "jsonwebtoken";
import pinoHttp from "pino-http";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";
import type { Scope } from "../../device-pairing/contract";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("commits separate password-bound handles and rejects stale authority", async t => {
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL);
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
  const { authRouter } = await import("../auth.router");
  const { env } = await import("../../../config/env");
  const { httpLogRedact } = await import("../../../lib/http-log-redact");
  const { prisma } = await import("../../../lib/db");
  const { redis } = await import("../../../lib/redis");
  const { hashPassword, shutdownPasswordPool } = await import("../password-hash");
  const { bindPairingRequest, configurePairingSessions, retirePairingSessions } = await import("../pairing-sessions");
  const db = makeClient();
  const { tenantId } = await seedTenant(db, "auth-g16");
  const userId = randomUUID();
  const password = randomUUID();
  const passwordHash = await hashPassword(password, 4);
  const account = { tenantId, userId, role: "OWNER" };
  const token = jwt.sign(account, env.JWT_SECRET, { expiresIn: "1m" });
  // Unique documentation-only address isolates the limiter across parallel test roles.
  const clientIp = `2001:db8::${userId.slice(0, 8).replace(/(.{4})/, "$1:")}`;
  const logs: string[] = [];
  const server = express()
    .set("trust proxy", "loopback")
    .use(pinoHttp({ redact: httpLogRedact }, { write: line => logs.push(line) }))
    .use(express.json())
    .use("/api/v1/auth", authRouter)
    .listen(0, "127.0.0.1");
  t.onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await shutdownPasswordPool();
    await redis.del(`pairing:attempts:${userId}`, `rl:auth:pairing-session:${clientIp}`);
    redis.disconnect();
    await dropTenants(db, [tenantId]);
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
    vi.unstubAllEnvs();
  });
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/auth/pairing-session`;
  const post = async (side: "owner" | "phone") => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "X-Forwarded-For": clientIp, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ side, password }),
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { status: response.status, body: await response.json() as { handle?: string } };
  };
  await db.user.create({ data: {
    tenantId, id: userId, email: `${userId}@example.invalid`, role: "OWNER", passwordHash,
  } });
  expect((await post("owner")).status).toBe(503);
  // Test-only authority. The ordinary runtime connection cannot issue sessions.
  configurePairingSessions(action => db.$transaction(action));
  expect((await post("owner")).status).toBe(403);
  await db.user.update({ where: { id: userId, tenantId }, data: { emailVerifiedAt: new Date() } });
  const owner = await post("owner");
  const phone = await post("phone");
  expect([owner.status, phone.status]).toEqual([201, 201]);
  if (!owner.body.handle || !phone.body.handle) throw new Error("Missing pairing handle");
  expect(owner.body.handle === phone.body.handle).toBe(false);
  const bind = (side: "owner" | "phone", handle: string) => runWithTenant(tenantId, () =>
    bindPairingRequest(new WeakMap<Request, Scope>(), { auth: account } as Request, side, handle));
  expect(await bind("owner", owner.body.handle)).toBe(true);
  expect(await bind("phone", phone.body.handle)).toBe(true);
  expect(await bind("phone", owner.body.handle)).toBe(false);
  expect(await bind("owner", phone.body.handle)).toBe(false);
  await db.user.update({ where: { id: userId, tenantId }, data: { role: "MEMBER" } });
  expect((await post("phone")).status).toBe(403);
  await runWithTenant(tenantId, () => retirePairingSessions(userId));
  expect(await bind("owner", owner.body.handle)).toBe(false);
  expect(await bind("phone", phone.body.handle)).toBe(false);
  const audit = await db.activityLog.findMany({ where: { tenantId, actor: userId, action: "pairing.authenticated" } });
  expect(audit).toHaveLength(2);
  expect(logs.length).toBeGreaterThan(0);
  const recorded = JSON.stringify([audit, logs]);
  for (const value of [password, passwordHash, token, owner.body.handle, phone.body.handle]) {
    expect(recorded.includes(value)).toBe(false);
  }
}, 20_000);
