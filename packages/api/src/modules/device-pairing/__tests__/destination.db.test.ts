import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { devicePairing as protocol } from "@braavo/core";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { enrollmentInput } from "../contract";
import { fingerprint, possessionInput } from "../delegation-contract";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !!process.env.TEST_RUNTIME_DATABASE_URL)(
  "rejects unrestricted database access for destination proof", async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL);
    try {
      const { bootstrapPairing } = await import("../../../lib/pairing-bootstrap");
      vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
      vi.stubEnv("PAIRING_DATABASE_URL", process.env.TEST_DATABASE_URL);
      await expect(bootstrapPairing()).rejects.toThrow("unavailable");
    } finally {
      vi.unstubAllEnvs();
    }
  });

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL || !process.env.TEST_RUNTIME_DATABASE_URL)
.each(["phone revoke", "rotation", "key revoke", "receipt expiry", "challenge failure", "late proof", "private revoke", "private switch"] as const)(
  "restricts delivery to one proven original destination until %s", async mode => {
  vi.resetModules();
  const { runWithTenant } = await import("../../../lib/tenant-context");
  vi.stubEnv("PAIRED_APPROVAL_OUTBOX", "false");
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  const { bootstrapPairing } = await import("../../../lib/pairing-bootstrap");
  if (!process.env.TEST_PAIRING_DATABASE_URL) {
    if (process.env.REQUIRE_DB_TESTS) throw new Error("Missing test executor");
    return;
  }
  vi.stubEnv("PAIRING_DATABASE_URL", process.env.TEST_PAIRING_DATABASE_URL);
  const executor = (await bootstrapPairing())!;
  const db = makeClient();
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "g16");
  const { redis } = await import("../../../lib/redis");
  const { prisma } = await import("../../../lib/db");
  const { errorHandler } = await import("../../../middleware/error");
  const { hashPassword, shutdownPasswordPool } = await import("../../auth/password-hash");
  const { authRouter } = await import("../../auth/auth.router");
  const { pairingRouter } = await import("../router");
  const app = express();
  // Synthetic TLS terminator on loopback only. Exercise the actual native
  // header path, including Express proxy trust, with no client-scope injection.
  app.set("trust proxy", "loopback");
  const { capturePairingHandle } = await import("../handle");
  app.use(capturePairingHandle);
  app.use(express.json());
  app.use("/auth", authRouter);
  app.use("/device-pairing/v1", pairingRouter(protocol, executor.transaction));
  const { relayRouter } = await import("../../relay/router");
  const { configurePairedApprovals } = await import("../../approval/paired-approval");
  const { pairedOutbox, issuePairedGrant, readPairedDestination } = await import("../../../lib/paired-outbox");
  const { computeActionHash } = await import("../../approval/exact-action");
  app.use("/relay", relayRouter);
  app.use(errorHandler);
  const clientIp = `2001:db8::${tenantId.slice(0, 8).replace(/(.{4})/, "$1:")}`;
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const userId = randomUUID();
    const account = { tenantId, userId };
    const password = randomUUID();
    const passwordHash = await hashPassword(password, 4);
    await db.user.create({ data: { tenantId, id: userId, role: "ADMIN",
      email: userId + "@example.invalid", emailVerifiedAt: new Date(), passwordHash } });
    await db.companyMember.create({ data: { tenantId, companyId, userId } });
    const { createPushSession, registerPushDevice } = await import("../../../lib/pushOwnership");
    const pushSessionId = randomUUID();
    const other = randomUUID();
    const register = (id: string, revision: number) => runWithTenant(tenantId, () =>
      registerPushDevice({ ...account, pushSessionId: id },
        { token: "fixture-" + id, revision, platform: "ios", locale: "en" }));
    for (const id of [pushSessionId, other]) {
      await runWithTenant(tenantId, () => createPushSession(account, id, new Date(Date.now() + 300_000)));
      await register(id, 1);
    }
    const destination = await import("../destination");
    const challenges: Array<{ challengeId: string; nonce: string }> = [];
    const http = fetch;
    const messages: Array<{ to: string; data: unknown }> = [];
    let timeout = false;
    let aborted = false;
    const privatePush = mode.startsWith("private");
    const { configurePairedSender } = await import("../../../lib/paired-sender");
    if (privatePush) {
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        const batch = JSON.parse(String(init.body));
        messages.push(...batch);
        if (batch[0].data.kind === "pairing-challenge") challenges.push(batch[0].data);
        if (timeout) {
          await once(init.signal!, "abort");
          aborted = init.signal!.aborted;
          throw new Error("unknown outcome");
        }
        return Response.json({ data: [{ status: "ok", id: "fixture" }] });
      });
      vi.stubEnv("PAIRED_PRIVATE_PUSH", "true");
      configurePairedApprovals(configurePairedSender(executor.transaction));
    } else destination.configureDestinationChallenge(async (device, data) => {
      expect(device.pushSessionId).toBe(pushSessionId);
      challenges.push(data);
      return mode !== "challenge failure";
    });
    const request = (path: string, handle: string, body?: unknown, login = pushSessionId) =>
      http(base + path, { method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { "X-Forwarded-For": clientIp, "Content-Type": "application/json", ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}), "X-Forwarded-Proto": "https",
          Authorization: "Bearer " + jwt.sign({ tenantId, userId, pushSessionId: login, role: "ADMIN" }, process.env.JWT_SECRET!) } });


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
      const start = () => post("destination/begin", phone.secret, { intentId });
      expect((await start()).status).toBe(404);
      vi.stubEnv("PAIRED_APPROVAL_OUTBOX", "true");
      expect((await post("destination/begin", owner.secret, { intentId })).status).toBe(403);
      expect((await post("destination/begin", phone.secret, { intentId, pushSessionId })).status).toBe(400);
      const response = await start();
      expect(response.status).toBe(mode === "challenge failure" ? 403 : 202);
      expect((await start()).status).toBe(403);
      expect(challenges).toHaveLength(1);
      const { challengeId, nonce } = challenges[0];

      const transcript = JSON.stringify(["braavo.push-destination", 1, "ES256", intentId,
        binding.deviceId, binding.keyId, challengeId, nonce]);
      const proof = { challengeId, nonce, signature: await sign(transcript) };
      const prove = (body: unknown) => post("destination/prove", phone.secret, body);
      expect((await prove({ ...proof, nonce: "0".repeat(64) })).status).toBe(403);
      expect((await prove({ ...proof, signature: await sign(transcript + " ") })).status).toBe(403);
      expect((await request("/device-pairing/v1/destination/prove", phone.secret, proof, other)).status).toBe(403);
      if (mode === "challenge failure") {
        expect(await response.json()).toEqual({ error: "denied" });
        expect((await prove(proof)).status).toBe(403);
        return null;
      }
      expect(await response.json()).toEqual({ challengeId, expiresAtMs: expect.any(Number) });
      if (mode !== "late proof") {
        const results = await Promise.all([prove(proof), prove(proof)]);
        expect(results.map(r => r.status).sort()).toEqual([200, 403]);
        expect(await results.find(r => r.ok)!.json()).toEqual(binding);
      }
      expect((await post("delegation/review", owner.secret, { challengeHash })).status).toBe(200);
      const decision = { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey) };
      const decide = (value: string) => post("delegation/decide", owner.secret, { ...decision, password: value });
      const approved = await decide(password);
      expect(approved.status).toBe(200);
      expect((await post("enroll", phone.secret, {
        ...binding, confirmed: true, qrText, signature: await sign(enrollmentInput(owner.scope, challengeHash, binding)),
      })).status).toBe(200);
      if (mode === "late proof") {
        expect((await prove(proof)).status).toBe(403);
        return null;
      }
      const revoke = (confirmed: boolean) => post("destination/revoke", phone.secret, { intentId, confirmed });
      return { owner, phone, publicKey, device: { ...binding, challengeHash }, revoke, retire: () =>
        post("revoke", owner.secret, { ...binding, confirmed: true }) };
    })();
    if (!pair) return;
    const { transaction } = executor;
    if (!privatePush) configurePairedApprovals(pairedOutbox(transaction));
    const runId = randomUUID();
    await db.run.create({ data: { id: runId, tenantId, pipelineId, workspaceId: companyId, ownerUserId: userId,
      status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
    const action = { tenantId, runId, type: "SPEND", toolName: "test", input: {}, amountUsd: null };
    const surface = "desktop" as const;
    const registered = await request("/relay/sessions", "", { surface });
    const { sessionId: relaySessionId } = await registered.json() as { sessionId: string };
    const original = { surface, tenantId, companyId, pipelineId, runId, relaySessionId, recipientUserId: userId,
      publicKey: pair.publicKey, ownerSessionId: pair.owner.scope.sessionId, phoneSessionId: pair.phone.scope.sessionId,
      actionHash: computeActionHash(action), localTaskId: randomUUID(), localActionId: randomUUID() };
    const issue = (binding = original) => runWithTenant(tenantId, () =>
      issuePairedGrant(transaction, async () => ({ original: binding, action, description: "fixture" })));
    const enqueue = async () => {
      const localActionId = randomUUID();
      const id = (await issue({ ...original, localActionId }))!;
      expect(id).toMatch(/^p16_/);
      const postEvent = () => request("/relay/sessions/" + relaySessionId + "/events",
        pair.owner.secret, { type: "approval-request", actionId: localActionId,
          kind: "test", dialogText: "untrusted", approvalId: id });
      expect((await postEvent()).status).toBe(202);
      if (privatePush) {
        expect((await postEvent()).status).toBe(202);
        expect(await db.pairedOutbox.count({ where: { approvalId: id } })).toBe(1);
      }
      expect(await runWithTenant(tenantId, () => readPairedDestination(transaction, id))).toBeTruthy();
      return id;
    };
    if (privatePush) {
      const to = "fixture-" + pushSessionId;
      expect(messages).toEqual([{ to, priority: "high", ttl: 0, _contentAvailable: true,
        data: { kind: "pairing-challenge", challengeId: expect.any(String), nonce: expect.any(String) } }]);
      const id = await enqueue();
      expect(messages[1]).toEqual({ to, priority: "high", ttl: 0, sound: "default", channelId: "approvals",
        title: expect.any(String), data: { v: 1, kind: "approval", id } });
      await db.notificationPref.create({ data: { userId, approvals: false } });
      await enqueue();
      expect(messages).toHaveLength(2);
      await db.notificationPref.update({ where: { userId }, data: { approvals: true } });
      // ONY-06 e: a site question wakes the same phone once, and a push that fails does not lose the question.
      for (const flag of ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "PAIRED_PHONE_DECISIONS"]) vi.stubEnv(flag, "true");
      const { requestPhonePermission } = await import("../../approval/phone-permission");
      const policy = await import("../../approval/scoped-policy");
      const { buildApprovalStamp } = await import("../../approval/exact-action");
      const { tenantTx } = await import("../../../lib/db");
      const agentId = randomUUID();
      await db.agent.create({ data: { id: agentId, companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
      const runOf = { tenantId, pipelineId, workspaceId: companyId, ownerUserId: userId };
      const askSite = async () => {
        const { id: siteRun } = await db.run.create({ data: { ...runOf, status: "RUNNING", state: "RUNNING" } });
        const { id: phoneRun } = await db.run.create({ data: { ...runOf, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
          deadline: new Date(Date.now() + 120_000) } });
        const target = { tenantId, userId, companyId, agentId, runId: siteRun, planVersion: 1 };
        const [authorizationRevision, policyRevision] = await runWithTenant(tenantId, () => tenantTx(async tx =>
          [await policy.observePermissionRole(tx, target), await policy.currentPolicyRevision(tx, tenantId)]));
        const authority = { ...target, role: "ADMIN", toolName: "browser.read", origin: "https://example.org", authorizationRevision, policyRevision,
          mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
        const choice = { duration: "task", surface: "phone", actionHash: "v1:" + "4".repeat(64), expiresAt: Date.now() + 600_000 };
        const { id: approvalId } = await db.approval.create({ data: { ...buildApprovalStamp(policy.permissionAction(authority, choice)), runId: siteRun,
          type: "INPUT", status: "PENDING", description: "Synthetic" } });
        return runWithTenant(tenantId, () => requestPhonePermission(transaction, { owner: pair.owner.scope, approvalId, authority, choice,
          phone: pair.device, attest: async () => ({ runId: phoneRun, companyId, pipelineId, surface, relaySessionId, localActionId: randomUUID() }) }));
      };
      const siteId = await askSite();
      expect(siteId).toMatch(/^p16_/);
      expect(messages.slice(2)).toEqual([{ ...messages[1], data: { v: 1, kind: "approval", id: siteId } }]);
      timeout = true;
      expect(await askSite()).toMatch(/^p16_/);
      expect(aborted).toBe(true);
      timeout = aborted = false;
      expect(messages.splice(2)).toHaveLength(2);
      if (mode === "private revoke") {
        timeout = true;
        await enqueue();
        expect(aborted).toBe(true);
        timeout = false;
        expect(messages).toHaveLength(3);
        expect((await pair.revoke(true)).status).toBe(200);
      } else {
        // A late preference lookup cannot start a send after the deadline.
        const read = vi.spyOn(prisma.notificationPref, "findUnique");
        let finish!: () => void;
        const slow = new Promise<null>(resolve => { finish = () => resolve(null); });
        read.mockReturnValueOnce(slow as ReturnType<typeof prisma.notificationPref.findUnique>);
        await enqueue();
        expect(read).toHaveBeenCalledOnce();
        finish();
        read.mockRestore();
        await new Promise(resolve => setImmediate(resolve));
        expect(messages).toHaveLength(2);
        const next = { tenantId, userId: randomUUID(), pushSessionId: randomUUID() };
        await db.user.create({ data: { id: next.userId, tenantId, passwordHash,
          email: next.userId + "@example.invalid" } });
        await runWithTenant(tenantId, async () => {
          await createPushSession(next, next.pushSessionId, new Date(Date.now() + 300_000));
          await registerPushDevice(next, { token: to, revision: 1, platform: "ios", locale: "en" });
        });
      }
      await enqueue();
      expect(messages).toHaveLength(mode === "private revoke" ? 3 : 2);
      return;
    }
    const sent: unknown[] = [];
    const duringDispatch: number[] = [];
    const dispatch = (id: string, fail = false, tenant = tenantId) => runWithTenant(tenant, () =>
      destination.withPairedPushTarget(transaction, id, async (device, data) => {
        sent.push([device.pushSessionId, data]);
        duringDispatch.push((await pair.revoke(true)).status);
        if (fail) throw new Error("uncertain");
        return true;
      }));
    const id = await enqueue();
    expect(await dispatch(id, false, randomUUID())).toBe(false);
    expect((await Promise.all([dispatch(id), dispatch(id)])).sort()).toEqual([false, true]);
    expect(sent).toEqual([[pushSessionId, { kind: "approval", id }]]);
    const failed = await enqueue();
    expect(await dispatch(failed, true)).toBe(false);
    expect(await dispatch(failed)).toBe(false);
    const final = await enqueue();
    if (mode === "rotation") {
      await register(pushSessionId, 2);
    } else if (mode === "receipt expiry") {
      const digest = createHash("sha256").update(JSON.stringify([tenantId, userId, pair.phone.scope.sessionId])).digest("hex");
      const slot = "paired:destination:v1:{" + digest + "}";
      const ttl = await redis.pttl(slot);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(300_000);
      expect(await redis.pexpire(slot, 0)).toBe(1);
    } else if (mode === "key revoke") {
      expect((await pair.retire()).status).toBe(200);
    } else {
      expect((await pair.revoke(false)).status).toBe(400);
      expect((await pair.revoke(true)).status).toBe(200);
      expect((await pair.revoke(true)).status).toBe(403);
    }
    expect(await dispatch(final)).toBe(false);
    expect(sent).toHaveLength(2);
    expect(duringDispatch).toEqual([409, 409]);
  } finally {
    vi.unstubAllGlobals();
    server.close();
    await shutdownPasswordPool();
    redis.disconnect();
    await executor.disconnect();
    await dropTenants(db, [tenantId]);
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
    vi.unstubAllEnvs();
  }
}, 30000);
