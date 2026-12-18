import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { devicePairing as protocol } from "@braavo/core";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../__tests__/db/db-harness";
import { runWithTenant } from "../../lib/tenant-context";
import { enrollmentInput } from "../../modules/device-pairing/contract";
import { fingerprint, possessionInput } from "../../modules/device-pairing/delegation-contract";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("boots a dedicated tenant-scoped executor and retires the enrolled pair", async () => {
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  const { bootstrapPairing } = await import("../../lib/pairing-bootstrap");
  const { runWithoutTenant } = await import("../../lib/tenant-context");
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "false");
  vi.stubEnv("PAIRING_DATABASE_URL", "");
  if (process.env.TEST_PAIRING_DATABASE_URL) await expect(bootstrapPairing()).rejects.toThrow("retirement");
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
  await expect(bootstrapPairing()).rejects.toThrow("required");
  vi.stubEnv("PAIRING_DATABASE_URL", process.env.DATABASE_URL);
  await expect(bootstrapPairing()).rejects.toThrow("unavailable");
  if (!process.env.TEST_PAIRING_DATABASE_URL) {
    if (process.env.REQUIRE_DB_TESTS) throw new Error("Missing test executor");
    return;
  }
  vi.stubEnv("PAIRING_DATABASE_URL", process.env.TEST_PAIRING_DATABASE_URL);
  if (!process.env.TEST_RUNTIME_DATABASE_URL) {
    await expect(bootstrapPairing()).rejects.toThrow("unavailable");
    return;
  }
  const executor = (await bootstrapPairing())!;
  await expect(executor.transaction(async () => true)).rejects.toThrow("tenant scope");
  const db = makeClient();
  const { tenantId, companyId } = await seedTenant(db, "g16");
  const { redis } = await import("../../lib/redis");
  const { prisma } = await import("../../lib/db");
  const { errorHandler } = await import("../../middleware/error");
  const { hashPassword, shutdownPasswordPool } = await import("../../modules/auth/password-hash");
  const auth = await import("../../modules/auth/pairing-sessions");
  const { authRouter } = await import("../../modules/auth/auth.router");
  const { pairingRouter } = await import("../../modules/device-pairing/router");
  const app = express();
  // Synthetic TLS terminator on loopback only. Exercise the actual native
  // header path, including Express proxy trust, with no client-scope injection.
  app.set("trust proxy", "loopback");
  const { capturePairingHandle } = await import("../../modules/device-pairing/handle");
  app.use(capturePairingHandle);
  app.use(express.json());
  app.use("/auth", authRouter);
  app.use("/device-pairing/v1", pairingRouter(protocol, executor.transaction));
  app.use(errorHandler);
  const clientIp = `2001:db8::${tenantId.slice(0, 8).replace(/(.{4})/, "$1:")}`;
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const userId = randomUUID();
    const peer = randomUUID();
    const account = { tenantId, userId };
    const password = randomUUID();
    const passwordHash = await hashPassword(password, 4);
    await db.user.createMany({ data: [userId, peer].map(id => ({
      tenantId, id, role: "ADMIN" as const, email: id + "@example.invalid", emailVerifiedAt: new Date(), passwordHash,
    })) });
    await db.companyMember.createMany({ data: [userId, peer].map(id => ({ tenantId, companyId, userId: id })) });
    const request = (path: string, handle: string, body?: unknown, actor = userId) =>
      fetch(base + path, { method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { "X-Forwarded-For": clientIp, "Content-Type": "application/json", ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}), "X-Forwarded-Proto": "https",
          Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "ADMIN" }, process.env.JWT_SECRET!) } });


    const pair = await (async () => {
      async function session(side: "phone" | "owner") {
        const response = await request("/auth/pairing-session", "", { side, password });
        expect(response.status).toBe(201);
        const { handle: secret } = await response.json() as { handle: string };
        const { id: sessionId } = await db.pairingSession.findFirstOrThrow({
          where: { ...account, side }, select: { id: true },
        });
        return { secret, scope: { ...account, sessionId } };
      }
      const owner = await session("owner");
      const phone = await session("phone");
      const post = (path: string, handle: string, body: unknown) =>
        request("/device-pairing/v1/" + path, handle, body);
      expect((await post("issue", phone.secret, {})).status).toBe(403);
      const issued = await post("issue", owner.secret, {});
      expect(issued.status).toBe(200);
      const { qrText } = await issued.json() as { qrText: string };
      const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
      const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
      const sign = async (message: string) => Buffer.from(await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(message))).toString("base64url");
      const binding = { deviceId: randomUUID(), keyId: randomUUID() };
      const intent = await post("delegation/begin", phone.secret, { ...binding, publicKey, qrText });
      expect(intent.status).toBe(200);
      const { intentId } = await intent.json() as { intentId: string };
      expect((await post("delegation/prove", phone.secret, { intentId,
        signature: await sign(possessionInput(intentId, challengeHash, { ...binding, publicKey })) })).status).toBe(200);
      expect((await post("delegation/review", owner.secret, { challengeHash })).status).toBe(200);
      const decision = { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey) };
      // Fresh purpose-bound reauthentication belongs to the auth authority.
      expect((await post("delegation/decide", owner.secret, decision)).status).toBe(403);
      const decide = (value: string) => post("delegation/decide", owner.secret, { ...decision, password: value });
      expect((await decide("wrong")).status).toBe(403);
      expect(await db.pairingReceipt.count({ where: account })).toBe(0);
      const approved = await decide(password);
      expect(approved.status).toBe(200);
      expect(await approved.json()).toEqual({ decision: "APPROVE", validUntil: expect.any(Number) });
      expect((await decide(password)).status).toBe(403);
      const status = () => post("delegation/status", owner.secret, { intentId, challengeHash });
      expect((await status()).status).toBe(403);
      expect((await post("enroll", phone.secret, {
        ...binding, confirmed: true, qrText, signature: await sign(enrollmentInput(owner.scope, challengeHash, binding)),
      })).status).toBe(200);
      expect(await (await status()).json()).toEqual({
        ...binding, intentId, fingerprint: decision.fingerprint, expiresAtMs: expect.any(Number),
      });
      expect(await (await post("list", owner.secret, {})).json()).toEqual({ devices: [binding] });
      return { owner, phone, publicKey, status, revoke: () => post("revoke", owner.secret, { ...binding, confirmed: true }) };
    })();

    expect(await runWithTenant(randomUUID(), () => executor.transaction(tx =>
      tx.pairingSession.count({ where: { userId } })))).toBe(0);
    await expect(runWithTenant(tenantId, () => executor.transaction(tx =>
      tx.user.updateMany({ where: { id: userId }, data: { role: "OWNER" } })))).rejects.toThrow();
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect((await pair.revoke()).status).toBe(403);
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    expect((await pair.revoke()).status).toBe(200);
    expect((await pair.status()).status).toBe(403);
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "false");
    await runWithoutTenant("route:auth", () => auth.retirePairingSessions(userId));
    expect(await db.pairingSession.count({ where: { userId, revokedAt: null } })).toBe(0);
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
    const fresh = await runWithTenant(tenantId, () => auth.startPairingSession(account, "phone", password));
    expect(fresh).toBeTruthy();
    await runWithTenant(tenantId, () => auth.resetWithRetirement(account, async tx =>
      (await (tx ?? prisma).user.updateMany({ where: { id: userId, tenantId }, data: { passwordHash: null } })).count));
    expect(await db.pairingSession.count({ where: { userId, revokedAt: null } })).toBe(0);
  } finally {
    server.close();
    await shutdownPasswordPool();
    redis.disconnect();
    await executor.disconnect();
    await dropTenants(db, [tenantId]);
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
    vi.unstubAllEnvs();
  }
}, 30000);
