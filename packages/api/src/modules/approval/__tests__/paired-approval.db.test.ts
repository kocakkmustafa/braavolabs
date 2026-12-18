import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { enrollmentInput } from "../../device-pairing/contract";
import { fingerprint, possessionInput } from "../../device-pairing/delegation-contract";
import { buildApprovalStamp } from "../exact-action";
import type { PairedApprovalBinding } from "../paired-approval";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("requires a committed original recipient, live delegated pair and exact pending run on both paths", async () => {
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
  const db = makeClient();
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "g16");
  const { redis } = await import("../../../lib/redis");
  const { prisma } = await import("../../../lib/db");
  const { errorHandler } = await import("../../../middleware/error");
  const { hashPassword } = await import("../../auth/password-hash");
  const auth = await import("../../auth/pairing-sessions");
  const { relayRouter } = await import("../../relay/router");
  const { relayHostEnd } = await import("../../relay/bus");
  const { approvalRouter } = await import("../router");
  const { configurePairedApprovals } = await import("../paired-approval");
  const { authRouter } = await import("../../auth/auth.router");
  const { pairingRouter } = await import("../../device-pairing/router");
  const app = express();
  // Synthetic TLS terminator on loopback only. Exercise the actual native
  // header path, including Express proxy trust, with no client-scope injection.
  app.set("trust proxy", "loopback");
  const { capturePairingHandle } = await import("../../device-pairing/handle");
  app.use(capturePairingHandle);
  app.use(express.json());
  app.use("/auth", authRouter);
  app.use("/device-pairing/v1", pairingRouter(protocol, action => db.$transaction(action)));
  app.use("/relay", relayRouter);
  app.use("/approvals", approvalRouter);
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

    auth.configurePairingSessions(action => db.$transaction(action));
    const pair = await (async () => {
      async function session(side: "phone" | "owner") {
        const response = await request("/auth/pairing-session", "", { side, password });
        expect(response.status).toBe(201);
        const { handle: secret } = await response.json() as { handle: string };
        // Read the committed identity for the synthetic producer only.
        // No request is assigned a user or pairing scope by the harness.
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
      const decide = (body: unknown, handle = owner.secret) => post("delegation/decide", handle, body);
      const confirmed = { ...decision, password };
      const status = (handle = owner.secret) => post("delegation/status", handle, { intentId, challengeHash });
      expect((await decide(confirmed, phone.secret)).status).toBe(403);
      expect((await decide({ ...confirmed, receiptId: "client" })).status).toBe(400);
      expect((await decide({ ...confirmed, password: "ü".repeat(37) })).status).toBe(400);
      expect((await decide({ ...confirmed, fingerprint: "0".repeat(64) })).status).toBe(403);
      expect((await decide({ ...confirmed, password: "wrong" })).status).toBe(403);
      expect(await db.pairingReceipt.count({ where: account })).toBe(0);
      await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
      expect((await decide(confirmed)).status).toBe(403);
      await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
      const accepted = await decide(confirmed);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ decision: "APPROVE", validUntil: expect.any(Number) });
      expect((await decide(confirmed)).status).toBe(403);
      expect(await db.pairingReceipt.count({ where: { ...account, consumedAt: { not: null } } })).toBe(1);
      expect((await status()).status).toBe(403);
      expect((await post("enroll", phone.secret, {
        ...binding, confirmed: true, qrText, signature: await sign(enrollmentInput(owner.scope, challengeHash, binding)),
      })).status).toBe(200);
      expect((await status(phone.secret)).status).toBe(403);
      const replacement = await request("/auth/pairing-session", "", { side: "owner", password });
      expect(replacement.status).toBe(201);
      expect((await status((await replacement.json() as { handle: string }).handle)).status).toBe(403);
      expect((await post("delegation/status", owner.secret, { intentId, challengeHash: "0".repeat(64) })).status).toBe(403);
      const expires = await db.pairingSession.findMany({
        where: { ...account, id: { in: [owner.scope.sessionId, phone.scope.sessionId] } },
      });
      expect(await (await status()).json()).toEqual({ ...binding, intentId, fingerprint: decision.fingerprint,
        expiresAtMs: Math.min(...expires.map(s => s.expiresAt.getTime())) });
      // An explicitly denied second phone key cannot borrow the first
      // approval, even under the same two live sessions.
      const second = await post("issue", owner.secret, {});
      const { qrText: otherQr } = await second.json() as { qrText: string };
      const { challengeHash: otherHash } = (await protocol.parsePairingQr(otherQr))!;
      const otherKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const otherPublic = Buffer.from(await crypto.subtle.exportKey("raw", otherKey.publicKey)).toString("hex");
      const otherBinding = { deviceId: randomUUID(), keyId: randomUUID() };
      const other = await post("delegation/begin", phone.secret, { ...otherBinding, publicKey: otherPublic, qrText: otherQr });
      const { intentId: otherId } = await other.json() as { intentId: string };
      const otherSign = async (message: string) => Buffer.from(await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" }, otherKey.privateKey, new TextEncoder().encode(message))).toString("base64url");
      expect((await post("delegation/prove", phone.secret, { intentId: otherId,
        signature: await otherSign(possessionInput(otherId, otherHash, { ...otherBinding, publicKey: otherPublic })) })).status).toBe(200);
      const denial = { intentId: otherId, fingerprint: fingerprint(otherPublic), decision: "DENY", password };
      expect((await decide(denial)).status).toBe(403);
      expect((await post("delegation/review", owner.secret, { challengeHash: otherHash })).status).toBe(200);
      expect(await (await decide(denial)).json()).toEqual({ decision: "DENY" });
      expect((await decide({ ...denial, decision: "APPROVE" })).status).toBe(403);
      expect((await post("enroll", phone.secret, {
        ...otherBinding, confirmed: true, qrText: otherQr,
        signature: await otherSign(enrollmentInput(owner.scope, otherHash, otherBinding)),
      })).status).toBe(403);
      const devices = await post("list", owner.secret, {});
      expect(await devices.json()).toEqual({ devices: [binding] });
      return { owner, phone, publicKey, status, revoke: () => post("revoke", owner.secret, { ...binding, confirmed: true }) };
    })();

    const runId = randomUUID();
    await db.run.create({ data: { id: runId, pipelineId, tenantId, workspaceId: companyId, ownerUserId: userId,
      status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
    let row: PairedApprovalBinding | null = null;
    let rollback = false;
    // Synthetic producer + transaction-local outbox stand-in. A unique test
    // log id exercises the actual DB commit/rollback and simultaneous claims.
    const configure = () => configurePairedApprovals({
      transaction: action => db.$transaction(action),
      async lock(tx) {
        if (!row) return null;
        const claim = await tx.activityLog.findUnique({ where: { id: row.approvalId } });
        return { ...row, claimedAt: claim?.createdAt ?? null };
      },
      async claimAndEnqueue(tx, b, data) {
        const result = await tx.activityLog.createMany({ skipDuplicates: true, data: [{
          id: b.approvalId, tenantId, actor: b.recipientUserId, action: "test.g16", resource: "test", details: data,
        }] });
        return !rollback && result.count === 1;
      },
    });
    for (const surface of ["cli", "desktop"] as const) {
      const registered = await request("/relay/sessions", "", { surface });
      const { sessionId } = await registered.json() as { sessionId: string };
      const stamp = buildApprovalStamp({ tenantId, runId, type: "SPEND", toolName: "test", input: {}, amountUsd: 1 });
      const { id } = await db.approval.create({ data: { runId, description: "test", ...stamp } });
      const localActionId = "ap_" + randomUUID();
      const event = { type: "approval-request", actionId: localActionId, kind: "test", dialogText: "private" };
      const send = (handle = pair.owner.secret, actionId = localActionId) =>
        request("/relay/sessions/" + sessionId + "/events", handle, { ...event, actionId, approvalId: id, taskId: "forged" });
      const read = (handle = pair.phone.secret, actor = userId, locator = id) =>
        request("/approvals/" + locator + "/recipient", handle, undefined, actor);
      const claim = () => db.activityLog.findUnique({ where: { id } });
      if (surface === "cli") {
        expect((await send()).status).toBe(202);
        expect((await read()).status).toBe(404);
        configure();
      }
      row = null;
      expect((await send()).status).toBe(202);
      const original = { surface, tenantId, recipientUserId: userId, approvalId: id, runId, companyId, pipelineId,
        ownerSessionId: pair.owner.scope.sessionId, phoneSessionId: pair.phone.scope.sessionId,
        publicKey: pair.publicKey, relaySessionId: sessionId, localActionId, localTaskId: randomUUID(),
        actionHash: stamp.actionHash, expiresAt: stamp.expiresAt, claimedAt: null, revokedAt: null };
      for (const patch of [{ localTaskId: "" }, { tenantId: randomUUID() }, { companyId: randomUUID() },
        { recipientUserId: peer }, { pipelineId: randomUUID() }, { runId: randomUUID() },
        { relaySessionId: randomUUID() }, { phoneSessionId: randomUUID() }, { ownerSessionId: randomUUID() },
        { actionHash: "v1:" + "0".repeat(64) }, { expiresAt: new Date(0) }]) {
        row = { ...original, ...patch };
        expect((await send()).status).toBe(202);
      }
      row = original;
      vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
      await send();
      vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
      await send(pair.phone.secret);
      await send(pair.owner.secret, " " + localActionId);
      await send(pair.owner.secret, id);
      expect(await claim()).toBeNull();
      expect((await read()).status).toBe(404);
      rollback = true;
      await send();
      expect(await claim()).toBeNull();
      rollback = false;
      await Promise.all([send(), send()]);
      expect(await claim()).toMatchObject({ actor: userId, details: { kind: "approval", id } });
      expect((await claim())!.details).toEqual({ kind: "approval", id });
      expect(await (await read()).json()).toEqual({ approvalId: id, runId, pipelineId, companyId });
      for (const response of [await read(pair.owner.secret), await read(pair.phone.secret, peer),
        await read(pair.phone.secret, userId, localActionId)]) expect(response.status).toBe(404);
      await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
      expect((await read()).status).toBe(404);
      await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
      await db.run.update({ where: { id: runId }, data: { ownerUserId: peer } });
      expect((await read()).status).toBe(404);
      await db.run.update({ where: { id: runId }, data: { ownerUserId: userId } });
      expect((await read()).status).toBe(200);
      if (surface === "cli") {
        await redis.set(relayHostEnd(tenantId, sessionId), "ended", "EX", 60);
        expect((await read()).status).toBe(404);
        await redis.del(relayHostEnd(tenantId, sessionId));
        await db.approval.update({ where: { id }, data: { expiresAt: new Date(0) } });
        expect((await read()).status).toBe(404);
        await db.approval.update({ where: { id }, data: { expiresAt: stamp.expiresAt, status: "REJECTED" } });
        expect((await read()).status).toBe(404);
      } else {
        expect((await pair.revoke()).status).toBe(200);
        expect((await pair.status()).status).toBe(403);
        expect((await read()).status).toBe(404);
      }
    }
    expect(await db.activityLog.count({ where: { tenantId, action: "test.g16" } })).toBe(2);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await dropTenants(db, [tenantId]);
    await redis.del(`rl:auth:pairing-session:${clientIp}`);
    redis.disconnect();
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
    vi.unstubAllEnvs();
  }
}, 45000);
