import { checkAuditExport } from "../../modules/approval/__tests__/audit-export-http";
import { receiptV1 } from "../../modules/device-pairing/decision-receipt";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { signedApproval, devicePairing as protocol } from "@braavo/core";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../__tests__/db/db-harness";
import { runWithTenant } from "../../lib/tenant-context";
import { enrollmentInput } from "../../modules/device-pairing/contract";
import { fingerprint, possessionInput } from "../../modules/device-pairing/delegation-contract";

// The ordinary run that is started here gets no job: the queue is shared with the other files, and a worker of theirs would take it.
const enqueue = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/runner", async original => ({ ...await original<typeof import("../../modules/pipeline/runner")>(), enqueueRun: enqueue }));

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
  vi.stubEnv("PAIRED_PHONE_DECISIONS", "true");
  const executor = (await bootstrapPairing())!;
  await expect(executor.transaction(async () => true)).rejects.toThrow("tenant scope");
  const db = makeClient();
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "g16");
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
  const { relayRouter } = await import("../../modules/relay/router");
  const { approvalRouter } = await import("../../modules/approval/router");
  const { configurePairedApprovals } = await import("../../modules/approval/paired-approval");
  const { pairedOutbox, issuePairedGrant, readPairedDestination } = await import("../../lib/paired-outbox");
  const { computeActionHash } = await import("../../modules/approval/exact-action");
  app.use("/relay", relayRouter);
  app.use("/approvals", approvalRouter);
  app.use("/paired-stops/v1", (await import("../../modules/device-pairing/stop-router")).pairedStopRouter());
  app.use("/runs", (await import("../../modules/run/router")).runRouter);
  app.use("/pipelines", (await import("../../modules/pipeline/router")).pipelineRouter);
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
    const { createPushSession, registerPushDevice } = await import("../../lib/pushOwnership");
    const pushSessionId = randomUUID();
    for (const login of [pushSessionId, randomUUID()]) {
      await runWithTenant(tenantId, () => createPushSession(account, login, new Date(Date.now() + 300_000)));
      await runWithTenant(tenantId, () => registerPushDevice({ ...account, pushSessionId: login },
        { token: "fixture-" + login, revision: 1, platform: "ios", locale: "en" }));
    }
    const http = fetch;
    const messages: Array<{ to: string; data: { challengeId: string; nonce: string } }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.startsWith(base + "/")) return http(url, init);
      if (url !== "https://exp.host/--/api/v2/push/send") throw Error("Unexpected transport");
      messages.push(...JSON.parse(String(init.body)));
      return Response.json({ data: [{ status: "ok", id: "fixture" }] });
    });
    vi.stubEnv("PAIRED_PRIVATE_PUSH", "true");
    const { configurePairedSender } = await import("../../lib/paired-sender");
    const sender = configurePairedSender(executor.transaction);
    const request = (path: string, handle: string, body?: unknown, actor = userId) =>
      fetch(base + path, { method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { "X-Forwarded-For": clientIp, "Content-Type": "application/json", ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}), "X-Forwarded-Proto": "https",
          Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, ...(actor === userId && path.startsWith("/device-pairing/v1/destination/") ? { pushSessionId } : {}), role: "ADMIN" }, process.env.JWT_SECRET!) } });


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
      vi.stubEnv("PAIRED_APPROVAL_OUTBOX", "true");
      expect((await post("destination/begin", phone.secret, { intentId })).status).toBe(202);
      expect(messages).toHaveLength(1);
      const { challengeId, nonce } = messages.pop()!.data;
      const transcript = JSON.stringify(["braavo.push-destination", 1, "ES256", intentId,
        binding.deviceId, binding.keyId, challengeId, nonce]);
      expect((await post("destination/prove", phone.secret, {
        challengeId, nonce, signature: await sign(transcript),
      })).status).toBe(200);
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
      return { intentId, challengeHash, sign, owner, phone, publicKey, binding, status, revoke: () => post("revoke", owner.secret, { ...binding, confirmed: true }) };
    })();

    const { transaction } = executor;
    const source = pairedOutbox(transaction);
    configurePairedApprovals(sender);
    const runId = randomUUID();
    await db.run.create({ data: { id: runId, tenantId, pipelineId, workspaceId: companyId, ownerUserId: userId,
      status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
    const action = { tenantId, runId, type: "SPEND", toolName: "test", input: { patch: "original" }, amountUsd: null };
    const surface = "desktop" as const;
    const registered = await request("/relay/sessions", "", { surface });
    const { sessionId: relaySessionId } = await registered.json() as { sessionId: string };
    const original = { surface, tenantId, companyId, pipelineId, runId, relaySessionId, recipientUserId: userId,
      publicKey: pair.publicKey, ownerSessionId: pair.owner.scope.sessionId, phoneSessionId: pair.phone.scope.sessionId,
      actionHash: computeActionHash(action), localTaskId: randomUUID(), localActionId: randomUUID() };
    const issue = (binding = original) => runWithTenant(tenantId, () =>
      issuePairedGrant(transaction, async () => ({ original: binding, action, description: "fixture" })));
    vi.stubEnv("PAIRED_APPROVAL_OUTBOX", "false");
    expect(await issue()).toBeNull();
    vi.stubEnv("PAIRED_APPROVAL_OUTBOX", "true");
    expect(await issue({ ...original, actionHash: "v1:" + "0".repeat(64) })).toBeNull();
    await expect(issue({ ...original, companyId: randomUUID() })).rejects.toThrow();
    await expect(issue({ ...original, phoneSessionId: pair.owner.scope.sessionId })).rejects.toThrow();
    const id = (await issue())!;
    expect(id).toMatch(/^p16_/);
    const grant = await db.approval.findUniqueOrThrow({ where: { id } });
    expect(grant.expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
    await expect(issue()).rejects.toThrow();
    expect(await db.approval.count({ where: { runId } })).toBe(1);
    const { PrismaClient } = await import("@prisma/client");
    const raw = new PrismaClient({ datasources: { db: { url: process.env.TEST_PAIRING_DATABASE_URL } } });
    try {
      expect(await raw.approval.findFirst({ where: { id }, select: { id: true } })).toBeNull();
      expect(await raw.company.findFirst({ where: { id: companyId }, select: { id: true } })).toBeNull();
      expect(await raw.companyMember.findFirst({ where: { companyId }, select: { id: true } })).toBeNull();
      expect(await raw.run.findFirst({ where: { id: runId }, select: { id: true } })).toBeNull();
      expect(await raw.pipeline.findFirst({ where: { id: pipelineId }, select: { id: true } })).toBeNull();
    } finally { await raw.$disconnect(); }
    await expect(db.approval.update({ where: { id }, data: {
      status: "APPROVED", decidedAt: new Date(), decidedBy: userId,
    } })).rejects.toThrow("Paired decision unavailable");
    const { notifyTenantUsers } = await import("../../services/push");
    const lookup = vi.spyOn(prisma.user, "findMany");
    await runWithTenant(tenantId, () => notifyTenantUsers(tenantId, "approval", {
      title: "expired", body: "", data: { kind: "approval", id },
    }));
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
    const read = (handle = pair.phone.secret) => request("/approvals/" + id + "/recipient", handle);
    const send = (actionId = original.localActionId) => request("/relay/sessions/" + relaySessionId + "/events",
      pair.owner.secret, { type: "approval-request", actionId, kind: "test", dialogText: "untrusted", approvalId: id });
    const dest = () => runWithTenant(tenantId, () => readPairedDestination(transaction, id));
    expect((await read()).status).toBe(404);
    await send(randomUUID());
    expect(await dest()).toBeNull();
    await expect(runWithTenant(tenantId, () => transaction(async tx => {
      const locked = await source.lock(tx, pair.owner.scope, { side: "owner", relaySessionId,
        localActionId: original.localActionId });
      expect(locked).toBeTruthy();
      expect(await source.claimAndEnqueue(tx, locked!, { kind: "approval", id })).toBe(true);
      throw new Error("rollback delivery");
    }))).rejects.toThrow("rollback delivery");
    expect(await dest()).toBeNull();
    expect((await Promise.all([send(), send()])).map(r => r.status)).toEqual([202, 202]);
    expect(await db.pairedOutbox.count({ where: { approvalId: id } })).toBe(1);
    expect((await read()).status).toBe(200);
    expect((await read(pair.owner.secret)).status).toBe(404);
    expect(await dest()).toEqual({ ...pair.binding, userId, publicKey: pair.publicKey, data: { kind: "approval", id } });
    expect(await runWithTenant(tenantId, async () => prisma.pairedOutbox.count({ where: { approvalId: id } }))).toBe(0);
    const { readPairedReview, commitPairedDecision } = await import("../../lib/paired-outbox");
    const review = (approvalId: string, actor = pair.phone.scope) => runWithTenant(tenantId, () =>
      transaction(tx => readPairedReview(tx, actor, approvalId)));
    const decide = (approvalId: string, envelope: unknown) => runWithTenant(tenantId, () =>
      transaction(tx => commitPairedDecision(tx, pair.phone.scope, approvalId, "APPROVED", envelope)));
    // Real owner request -> server pipeline snapshot -> restricted grant
    // and single outbox claim. No client task, action or recipient supplied.
    await db.pipeline.updateMany({ where: { id: pipelineId, company: { tenantId } },
      data: { steps: [{ name: "verify", agentRole: "reviewer", order: 0, config: { needsApproval: true } }] } });
    expect(messages.splice(0)).toHaveLength(1);
    const notification = (id: string) => ({ to: "fixture-" + pushSessionId, priority: "high", ttl: 0,
      sound: "default", channelId: "approvals", title: expect.any(String), data: { v: 1, kind: "approval", id } });
    const pin = { ...pair.binding, challengeHash: pair.challengeHash };
    const pairedStep = { ...pin, requestId: randomUUID(), relaySessionId, surface };
    const start = (handle = pair.owner.secret, body: unknown = { pairedStep }, actor = userId) =>
      request("/pipelines/" + pipelineId + "/paired-review", handle, body, actor);
    expect((await start()).status).toBe(409);
    vi.stubEnv("PAIRED_PIPELINE_TASKS", "true");
    expect((await start(pair.phone.secret)).status).toBe(409);
    expect((await start(pair.owner.secret, { pairedStep }, peer)).status).toBe(409);
    expect((await start(undefined, { pairedStep, input: { runId } })).status).toBe(409);
    const legacy = { pairedStep: { requestId: randomUUID(), relaySessionId, surface } };
    expect((await request("/pipelines/" + pipelineId + "/run", pair.owner.secret, legacy)).status).toBe(409);
    expect((await start(undefined, legacy)).status).toBe(409);
    expect((await start(undefined, {})).status).toBe(409);
    for (const field of Object.keys(pin)) {
      expect((await start(undefined, { pairedStep: { ...pairedStep, [field]: "0".repeat(64) } })).status).toBe(409);
    }
    // MAL-02: with the consent switch on, the review needs the approved quote beside the pairing request.
    vi.stubEnv("RUN_COST_CONSENT", "true");
    const unapproved = await start();
    expect(unapproved.status).toBe(409);
    const costQuote = ((await unapproved.json()) as { code: string; details: { quote: { quoteId: string; upperBoundUsd: string | null } } });
    expect(costQuote.code).toBe("cost-consent-required");
    const { quoteId, upperBoundUsd } = costQuote.details.quote;
    const costConsent = { quoteId, upperBoundUsd };
    expect((await start(undefined, { pairedStep, costConsent, input: { runId } })).status).toBe(409);
    const consented = { pairedStep: { ...pairedStep, requestId: randomUUID() }, costConsent };
    const consentedStart = await start(undefined, consented);
    expect(consentedStart.status).toBe(201);
    const approvedRun = (await consentedStart.json() as { runId: string }).runId;
    expect(await db.runCostConsent.findUnique({ where: { runId: approvedRun } })).toMatchObject({ tenantId, userId, quoteId, status: "unbounded" });
    expect((await request("/runs/" + approvedRun + "/stop", "", {})).status).toBe(200);
    messages.splice(0);
    vi.stubEnv("RUN_COST_CONSENT", "false");
    expect((await start(undefined, consented)).status).toBe(409); // switch off: an unknown field, as before
    // ENT-06: with a project limit as the source of budgets an ordinary run gets one, a paired review calls no tool and gets none.
    const { config } = await db.pipeline.findUniqueOrThrow({ where: { id: pipelineId }, select: { config: true } });
    await db.pipeline.update({ where: { id: pipelineId }, data: { config: { monthlyBudgetUsd: 10 } } });
    await db.activityLog.create({ data: { tenantId, actor: userId, action: "pipeline.budget.update", resource: "pipeline",
      resourceId: pipelineId, details: { monthlyBudgetUsd: 10 } } });
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    const plainRun = await request("/pipelines/" + pipelineId + "/run", "", {});
    expect(plainRun.status).toBe(201);
    const plainRunId = (await plainRun.json() as { id: string }).id;
    const budgetOf = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id }, select: { budgetUsd: true } })).budgetUsd;
    expect(Number(await budgetOf(plainRunId))).toBe(10);
    expect(enqueue.mock.calls.map(([id]) => id)).toEqual([plainRunId]);
    await db.run.update({ where: { id: plainRunId }, data: { status: "CANCELLED", completedAt: new Date() } });
    const started = await start();
    expect(started.status).toBe(201);
    const task = await started.json() as { approvalId: string; runId: string; reviewOnly: boolean };
    expect(task.reviewOnly).toBe(true);
    expect(await budgetOf(task.runId)).toBeNull();
    expect(await db.activityLog.count({ where: { tenantId, action: "run.budget", resourceId: task.runId } })).toBe(0);
    vi.stubEnv("RUN_BUDGET_SOURCE", "false");
    await db.pipeline.update({ where: { id: pipelineId }, data: { config: config ?? {} } });
    const snapshot = (await review(task.approvalId))!;
    expect(snapshot.action).toMatchObject({ runId: task.runId, toolName: "pipeline.step.review.v1",
      input: { gate: "step", name: "verify", stepIndex: 0, agentRole: "reviewer" } });
    expect(snapshot.binding).toMatchObject({ recipientUserId: userId, publicKey: pair.publicKey,
      localTaskId: task.runId, relaySessionId, phoneSessionId: pair.phone.scope.sessionId });
    expect(snapshot.binding.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
    expect((await start()).status).toBe(409);
    expect(await db.pairedOutbox.count({ where: { tenantId, approvalId: task.approvalId } })).toBe(1);
    expect((await request("/runs/" + task.runId + "/stop", "", {})).status).toBe(200);
    expect(await review(task.approvalId)).toBeNull();
    expect(messages).toEqual([notification(task.approvalId)]);
    const { withPairedPushTarget } = await import("../../modules/device-pairing/destination");
    const attempt = vi.fn(async () => true);
    await runWithTenant(tenantId, () => withPairedPushTarget(transaction, task.approvalId, attempt));
    expect(attempt).not.toHaveBeenCalled();
    const cliHost = await request("/relay/sessions", "", { surface: "cli" });
    const cliId = (await cliHost.json() as { sessionId: string }).sessionId;
    const cliRequest = { pairedStep: { ...pin, requestId: randomUUID(), relaySessionId: cliId, surface: "cli" } };
    const replies = await Promise.all([start(undefined, cliRequest), start(undefined, cliRequest)]);
    expect(replies.map(r => r.status).sort()).toEqual([201, 409]);
    const cliTask = await replies.find(r => r.ok)!.json() as typeof task;
    expect(messages).toEqual([notification(task.approvalId), notification(cliTask.approvalId)]);
    expect((await review(cliTask.approvalId))?.binding).toMatchObject({
      localTaskId: cliTask.runId, relaySessionId: cliId, phoneSessionId: pair.phone.scope.sessionId, recipientUserId: userId,
    });
    expect((await request("/device-pairing/v1/destination/revoke", pair.phone.secret,
      { intentId: pair.intentId, confirmed: true })).status).toBe(200);
    const revoked = await start(undefined, { pairedStep: { ...cliRequest.pairedStep, requestId: randomUUID() } });
    expect(revoked.status).toBe(201); // Review exists, but no fallback to the other login.
    expect(messages).toHaveLength(2);
    vi.stubEnv("PAIRED_PIPELINE_TASKS", "false");
    const signed = async (approvalId: string, override: Partial<signedApproval.Decision> = {}) => {
      const snapshot = (await review(approvalId))!;
      const payload = { ...pair.owner.scope, ...pair.binding, runId, approvalId, actionId: snapshot.binding.localActionId,
        actionHash: snapshot.binding.actionHash, nonce: snapshot.nonce, expiresAtMs: snapshot.binding.expiresAt.getTime(),
        decision: "APPROVED" as const, ...override };
      return { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload,
        signature: await pair.sign(signedApproval.signingInput(payload)!) };
    };
    expect(await review(id, pair.owner.scope)).toBeNull();
    expect((await review(id))?.action).toEqual(action);
    const candidate = { ...original, localActionId: randomUUID() };
    const reviewed = (await issue(candidate))!;
    expect(await review(reviewed)).toBeNull();
    await send(candidate.localActionId);
    action.input.patch = "changed";
    expect((await review(reviewed))?.action.input).toEqual({ patch: "original" });
    expect(await decide(reviewed, await signed(reviewed, { actionHash: computeActionHash(action) }))).toBe(false);
    action.input.patch = "original";
    expect(await decide(reviewed, await signed(reviewed, { decision: "REJECTED" }))).toBe(false);
    const audit = (approvalId: string) => db.$queryRaw`
      SELECT actor_id, owner_session_id, phone_session_id, device_id, key_id, action_hash, decision,
        decided_at < expires_at AS timely FROM paired_audit.decisions
      WHERE tenant_id = ${tenantId} AND approval_id = ${approvalId}`;
    const proof = await signed(reviewed);
    expect(await decide(reviewed, await signed(reviewed, { sessionId: pair.phone.scope.sessionId }))).toBe(false);
    expect(await decide(reviewed, await signed(reviewed, { nonce: "a".repeat(32) }))).toBe(false);
    await expect(runWithTenant(tenantId, () => transaction(async tx => {
      expect(await commitPairedDecision(tx, pair.phone.scope, reviewed, "APPROVED", proof)).toBe(true);
      throw new Error("rollback decision");
    }))).rejects.toThrow("rollback decision");
    const receipt = (target: string, actor = userId) =>
      request("/approvals/paired/receipt", "", { approvalId: target }, actor);
    expect((await receipt(reviewed)).status).toBe(404);
    expect(await audit(reviewed)).toEqual([]);
    expect(await decide(reviewed, { ...proof, signature: "A".repeat(86) })).toBe(false);
    expect((await Promise.all([decide(reviewed, proof), decide(reviewed, proof)])).sort()).toEqual([false, true]);
    expect(await db.approval.findUnique({ where: { id: reviewed } })).toMatchObject({
      status: "APPROVED", decidedBy: userId, consumedAt: null,
    });
    const facts = { actor_id: userId, owner_session_id: pair.owner.scope.sessionId,
      phone_session_id: pair.phone.scope.sessionId, device_id: pair.binding.deviceId, key_id: pair.binding.keyId,
      action_hash: original.actionHash, timely: true };
    expect(await audit(reviewed)).toEqual([{ ...facts, decision: "APPROVED" }]);
    await expect(db.$executeRaw`DELETE FROM paired_audit.decisions WHERE approval_id = ${reviewed}`)
      .rejects.toThrow("Immutable paired decision");
    await expect(db.$executeRaw`UPDATE paired_audit.decisions SET decision = 'REJECTED' WHERE approval_id = ${reviewed}`)
      .rejects.toThrow("Immutable paired decision");
    const paired = (target: string, op: string, body: unknown, handle = pair.phone.secret) =>
      request("/approvals/" + target + "/paired/" + op, handle, body);
    const cliReview = await paired(cliTask.approvalId, "review", {});
    expect(cliReview.status).toBe(200);
    expect(await cliReview.json()).toMatchObject({ surface: "cli", fields: { runId: cliTask.runId } });
    const cliDecision = { confirmed: true, decision: "APPROVED",
      envelope: await signed(cliTask.approvalId, { runId: cliTask.runId }) };
    expect((await paired(cliTask.approvalId, "decide", cliDecision)).status).toBe(200);
    expect((await paired(cliTask.approvalId, "decide", cliDecision)).status).toBe(404);
    expect((await receipt(cliTask.approvalId)).status).toBe(200);
    expect((await request("/runs/" + cliTask.runId + "/resume", "", {})).status).toBe(409);
    const rejection = await signed(id, { decision: "REJECTED" });
    const body = { confirmed: true, decision: "REJECTED", envelope: rejection };
    const response = await paired(id, "review", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ fields: { sessionId: pair.owner.scope.sessionId } });
    expect((await paired(id, "decide", body, pair.owner.secret)).status).toBe(404);
    expect((await paired(id, "decide", body)).status).toBe(200);
    expect((await paired(id, "decide", body)).status).toBe(404);
    expect(await audit(id)).toEqual([{ ...facts, decision: "REJECTED" }]);
    expect((await db.approval.findUniqueOrThrow({ where: { id } })).status).toBe("REJECTED");
    const first = await receipt(reviewed);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const approved = receiptV1.parse(await first.json());
    const rejected = receiptV1.parse(await (await receipt(id)).json());
    expect(approved.decision).toBe("APPROVED");
    expect(rejected).toMatchObject({ decision: "REJECTED", actorRef: approved.actorRef,
      deviceRef: approved.deviceRef, sessionRef: approved.sessionRef, phoneSessionRef: approved.phoneSessionRef,
      scope: { tenantRef: approved.scope.tenantRef, runRef: approved.scope.runRef } });
    expect(rejected.receiptRef).not.toBe(approved.receiptRef);
    expect(rejected.scope.approvalRef).not.toBe(approved.scope.approvalRef);
    expect(rejected.scope.actionRef).not.toBe(approved.scope.actionRef);
    expect(await db.$queryRaw`SELECT replace(receipt_id::text,'-','') AS ref, decided_at AS stamp
      FROM paired_audit.decisions WHERE approval_id=${id}`).toEqual([
      { ref: rejected.receiptRef, stamp: new Date(rejected.decidedAtMs) },
    ]);
    // BRA-408 Stop authority (PAIRED_PHONE_STOP): a device-signed Stop bound to the
    // run, relay and both sessions of a delivery the phone received; record only.
    const { commitPairedStop } = await import("../../modules/device-pairing/stop-claim");
    const { stopSigningInput } = await import("../../modules/device-pairing/stop-authority");
    const { pairedLink, verifyPairedChain } = await import("../../modules/approval/paired-chain");
    const signedStop = async (override: Record<string, unknown> = {}) => {
      const payload = { ...pair.owner.scope, ...pair.binding, runId, relaySessionId,
        nonce: randomUUID().replace(/-/g, ""), expiresAtMs: Date.now() + 60_000, ...override };
      return { protocol: "braavo.signed-stop", version: 1, algorithm: "ES256", payload,
        signature: await pair.sign(stopSigningInput(payload)!) };
    };
    const stopAs = (actor: typeof pair.phone.scope, envelope: unknown, tenant = tenantId, delivery = id) =>
      runWithTenant(tenant, () => transaction(tx => commitPairedStop(tx, actor, delivery, envelope)));
    // Direct executor calls reach the SQL rechecks that the TypeScript guards would stop first.
    const stopSql = (tx: Parameters<Parameters<typeof transaction>[0]>[0], over: Record<string, string | number> = {}) => {
      const a = { tenant: tenantId, origin: pair.owner.scope.sessionId, phone: pair.phone.scope.sessionId,
        device: pair.binding.deviceId, run: runId, relay: relaySessionId, nonce: randomUUID().replace(/-/g, ""),
        deadline: Date.now() + 60_000, ...over };
      return tx.$queryRaw<{ id: string | null }[]>`SELECT public.commit_signed_paired_stop(${a.tenant},${userId},
        ${a.origin},${a.phone},${pair.publicKey},${a.device},${pair.binding.keyId},${a.run},${a.relay},${a.nonce},
        ${BigInt(a.deadline)})::text AS id`;
    };
    const sqlStop = (over: Record<string, string | number>) =>
      runWithTenant(tenantId, () => transaction(tx => stopSql(tx, over)));
    const stopRows = () => db.$queryRaw`SELECT actor_id, owner_session_id, phone_session_id, device_id, key_id,
      run_id, relay_session_id FROM paired_audit.stops WHERE tenant_id = ${tenantId}`;
    const decisionLinks = () => db.$queryRaw<{ stream: string }[]>`SELECT l.stream, l.position, l.digest
      FROM paired_audit.links l JOIN paired_audit.decisions d USING (receipt_id)
      WHERE d.tenant_id = ${tenantId} ORDER BY l.stream, l.position`;
    const chainBefore = await decisionLinks();
    expect(chainBefore.length).toBeGreaterThan(0);
    const stop = await signedStop();
    // The mounted route: access token plus the phone's pairing handle, nothing else.
    const stopHttp = (op: "review" | "record",
      over: { target?: string; envelope?: unknown; handle?: string; actor?: string } = {}) =>
      request("/paired-stops/v1/" + op, over.handle ?? pair.phone.secret, { approvalId: over.target ?? id,
        ...(op === "record" ? { confirmed: true, envelope: over.envelope ?? stop } : {}) }, over.actor);
    vi.stubEnv("PAIRED_PHONE_STOP", "false");
    expect(await stopAs(pair.phone.scope, stop)).toBeNull();
    expect((await stopHttp("review")).status).toBe(404);
    expect((await stopHttp("record")).status).toBe(404);
    vi.stubEnv("PAIRED_PHONE_STOP", "true");
    const toSign = await stopHttp("review");
    expect(toSign.status).toBe(200);
    expect(await toSign.json()).toEqual({ fields: { ...pair.owner.scope, ...pair.binding, runId, relaySessionId } });
    for (const over of [{ handle: pair.owner.secret }, { handle: "" }, { actor: peer }, { target: "p16_" + randomUUID() }]) {
      expect((await stopHttp("review", over)).status).toBe(404);
      expect((await stopHttp("record", over)).status).toBe(404);
    }
    expect((await stopHttp("record", { envelope: rejection })).status).toBe(404);
    expect((await stopHttp("record", { envelope: await signedStop({ runId: cliTask.runId }) })).status).toBe(404);
    expect((await stopHttp("record", { envelope: { ...stop, signature: "A".repeat(86) } })).status).toBe(404);
    expect(await stopAs(pair.phone.scope, rejection)).toBeNull(); // a signed decision never grants Stop
    expect(await stopAs(pair.owner.scope, stop)).toBeNull();
    expect(await stopAs({ ...pair.phone.scope, userId: peer }, stop)).toBeNull();
    expect(await stopAs(pair.phone.scope, stop, randomUUID())).toBeNull();
    expect(await stopAs({ ...pair.phone.scope, tenantId: randomUUID() }, stop)).toBeNull();
    expect(await stopAs(pair.phone.scope, await signedStop({ runId: cliTask.runId }))).toBeNull();
    expect(await stopAs(pair.phone.scope, await signedStop({ relaySessionId: cliId }))).toBeNull();
    expect(await stopAs(pair.phone.scope, await signedStop({ expiresAtMs: Date.now() + 600_000 }))).toBeNull();
    expect(await stopAs(pair.phone.scope, { ...stop, signature: "A".repeat(86) })).toBeNull();
    await expect(runWithTenant(tenantId, () => transaction(async tx => {
      expect(await commitPairedStop(tx, pair.phone.scope, id, stop)).toBeTruthy();
      throw new Error("rollback stop");
    }))).rejects.toThrow("rollback stop");
    await expect(runWithTenant(tenantId, () => transaction(async tx => {
      expect((await stopSql(tx))[0]?.id).toMatch(/^[0-9a-f-]{36}$/); // control: valid arguments commit
      throw new Error("rollback stop");
    }))).rejects.toThrow("rollback stop");
    expect(await sqlStop({ deadline: Date.now() + 121_000 })).toEqual([{ id: null }]);
    expect(await sqlStop({ deadline: Date.now() - 1 })).toEqual([{ id: null }]);
    expect(await sqlStop({ tenant: randomUUID() })).toEqual([{ id: null }]);
    expect(await sqlStop({ phone: pair.owner.scope.sessionId })).toEqual([{ id: null }]);
    expect(await sqlStop({ origin: pair.phone.scope.sessionId })).toEqual([{ id: null }]);
    expect(await sqlStop({ device: randomUUID() })).toEqual([{ id: null }]);
    expect(await sqlStop({ relay: cliId })).toEqual([{ id: null }]);
    expect(await sqlStop({ nonce: "short" })).toEqual([{ id: null }]);
    await db.run.update({ where: { id: runId }, data: { completedAt: new Date(Date.now() - 300_000) } });
    expect(await sqlStop({})).toEqual([{ id: null }]); // ended long before the Stop
    await db.run.update({ where: { id: runId }, data: { completedAt: null } });
    // An invalidated delivery stays invalid for Stop, as for decisions. (The SQL claim
    // accepts any live delivery of the same run and relay, here `id`.)
    expect(await db.pairedApproval.updateMany({ where: { tenantId, approvalId: reviewed }, data: { revokedAt: new Date() } }))
      .toEqual({ count: 1 });
    expect(await stopAs(pair.phone.scope, await signedStop(), tenantId, reviewed)).toBeNull();
    expect((await stopHttp("review", { target: reviewed })).status).toBe(404);
    expect((await stopHttp("record", { target: reviewed })).status).toBe(404);
    expect(await stopRows()).toEqual([]);
    // One real Stop over HTTP, raced against itself: exactly one records.
    const raced = await Promise.all([stopHttp("record"), stopHttp("record")]);
    expect(raced.map(r => r.status).sort()).toEqual([200, 404]);
    const won = raced.find(r => r.ok)!;
    expect(won.headers.get("cache-control")).toBe("private, no-store");
    const reply = await won.json() as { recorded: boolean; receipt: { receiptRef: string } };
    expect(reply).toEqual({ recorded: true, receipt: expect.any(Object), // no chain internals
      attempt: { runId, nonce: stop.payload.nonce } });
    const stopRef = reply.receipt.receiptRef;
    const [stopLink] = await runWithTenant(tenantId, () => transaction(tx => tx.$queryRaw<{ value: unknown }[]>`
      SELECT public.read_paired_stop_link(${tenantId},${stopRef}::uuid,${userId}) AS value`));
    const committed = { link: pairedLink.parse(stopLink?.value) };
    expect(committed.link.receipt).toEqual(reply.receipt);
    expect(committed.link.receipt).toMatchObject({ protocol: "braavo.stop-audit", version: 1, decision: "STOPPED",
      actorRef: approved.actorRef, deviceRef: approved.deviceRef, sessionRef: approved.sessionRef,
      phoneSessionRef: approved.phoneSessionRef,
      scope: { tenantRef: approved.scope.tenantRef, runRef: approved.scope.runRef } });
    expect(committed.link.receipt.scope.approvalRef).not.toBe(approved.scope.approvalRef);
    expect(committed.link.receipt.scope.actionRef).not.toBe(approved.scope.actionRef);
    expect(committed.link.position).toBe(1);
    expect(chainBefore.map(link => link.stream)).not.toContain(committed.link.stream);
    expect(verifyPairedChain([committed.link], committed.link.head)).toBe(true);
    expect(await stopRows()).toEqual([{ actor_id: userId, owner_session_id: pair.owner.scope.sessionId,
      phone_session_id: pair.phone.scope.sessionId, device_id: pair.binding.deviceId, key_id: pair.binding.keyId,
      run_id: runId, relay_session_id: relaySessionId }]);
    expect(await stopAs(pair.phone.scope, stop)).toBeNull(); // replay: same nonce
    expect((await stopHttp("record")).status).toBe(404);
    expect(await stopAs(pair.phone.scope, await signedStop())).toBeNull(); // one Stop per run and relay
    expect((await stopRows() as unknown[]).length).toBe(1);
    expect(await decisionLinks()).toEqual(chainBefore);
    expect(await db.run.findUniqueOrThrow({ where: { id: runId }, select: { status: true } }))
      .toEqual({ status: "WAITING_APPROVAL" });
    await expect(db.$executeRaw`DELETE FROM paired_audit.stops WHERE tenant_id = ${tenantId}`).rejects.toThrow("Immutable");
    await expect(db.$executeRaw`UPDATE paired_audit.stops SET run_id = 'x' WHERE tenant_id = ${tenantId}`).rejects.toThrow("Immutable");
    await expect(runWithTenant(tenantId, () => transaction(tx =>
      tx.$queryRaw`SELECT * FROM paired_audit.stops`))).rejects.toThrow();
    const expectExportDenied = await checkAuditExport(request, id, reviewed, peer);
    expect((await receipt(id, peer)).status).toBe(404);
    expect((await request("/approvals/paired/receipt", "", { approvalId: id, tenantId })).status).toBe(404);
    expect((await request("/approvals/paired/receipt?actor=override", "", { approvalId: id })).status).toBe(404);
    vi.stubEnv("PAIRED_PHONE_DECISIONS", "false");
    expect((await receipt(id)).status).toBe(404);
    await expectExportDenied();
    vi.stubEnv("PAIRED_PHONE_DECISIONS", "true");
    expect(await runWithTenant(randomUUID(), () => transaction(tx => tx.$queryRaw`
      SELECT public.read_paired_receipt(${tenantId}, ${id}, ${userId}) AS result`))).toEqual([{ result: null }]);
    await expect(runWithTenant(tenantId, () => transaction(tx =>
      tx.$queryRaw`SELECT * FROM paired_audit.subjects`))).rejects.toThrow();
    const { consumeGrant, hasGrantCandidate } = await import("../../modules/approval/exact-action");
    const expected = { tenantId, runId, actionHash: original.actionHash };
    expect(await hasGrantCandidate(db, expected)).toBe(false);
    expect(await hasGrantCandidate(db, expected, reviewed)).toBe(false);
    expect(await consumeGrant(db, expected, new Date(), { approvalId: reviewed, useWindow: true }))
      .toEqual({ ok: false, reason: "no_grant" });
    const ordinary = await db.approval.create({ data: { ...expected, id: "p16X" + randomUUID(),
      description: "ordinary", status: "APPROVED", decidedAt: new Date(), decidedBy: userId,
      nonce: randomUUID(), expiresAt: grant.expiresAt } });
    expect(await consumeGrant(db, expected, new Date(), { useWindow: true }))
      .toEqual({ ok: true, approvalId: ordinary.id });
    await expect(db.approval.update({ where: { id: reviewed }, data: { consumedAt: new Date() } }))
      .rejects.toThrow("Paired decision unavailable");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: peer } });
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId } });
    expect(await dest()).toBeNull();
    expect((await read()).status).toBe(404);

    const next = { ...original, localActionId: randomUUID() };
    const second = (await issue(next))!;
    expect((await send(next.localActionId)).status).toBe(202);
    const reread = () => runWithTenant(tenantId, () => readPairedDestination(transaction, second));
    expect((await reread())?.deviceId).toBe(pair.binding.deviceId);
    const { relayHostEnd } = await import("../../modules/relay/bus");
    const marker = relayHostEnd(tenantId, relaySessionId);
    const interrupted = await signed(second);
    const verify = crypto.subtle.verify.bind(crypto.subtle);
    const duringVerify = vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args) => {
      const ok = await verify(...args);
      await redis.set(marker, "1", "EX", 30);
      return ok;
    });
    try {
      expect(await decide(second, interrupted)).toBe(false);
      expect(duringVerify).toHaveBeenCalledOnce();
    } finally {
      duringVerify.mockRestore();
      await redis.del(marker);
    }
    expect(await decide(second, interrupted)).toBe(false);
    expect(await audit(second)).toEqual([]);
    await redis.set(marker, "1", "EX", 30);
    expect(await reread()).toBeNull();
    await redis.del(marker);
    expect(await reread()).toBeNull();
    await expect(runWithTenant(tenantId, () => transaction(tx =>
      tx.pairedApproval.updateMany({ where: { approvalId: second }, data: { revokedAt: null } })))).rejects.toThrow();
    const third = { ...original, localActionId: randomUUID() };
    const pending = (await issue(third))!;
    await send(third.localActionId);
    const authorized = () => runWithTenant(tenantId, () => readPairedDestination(transaction, pending));
    expect((await authorized())?.keyId).toBe(pair.binding.keyId);
    expect(await runWithTenant(randomUUID(), () => executor.transaction(tx =>
      tx.pairingSession.count({ where: { userId } })))).toBe(0);
    await expect(runWithTenant(tenantId, () => executor.transaction(tx =>
      tx.user.updateMany({ where: { id: userId }, data: { role: "OWNER" } })))).rejects.toThrow();
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect((await receipt(id)).status).not.toBe(200);
    expect((await pair.revoke()).status).toBe(403);
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    expect(await authorized()).toBeNull();
    const cancelled = { ...original, localActionId: randomUUID() };
    const cancelledId = (await issue(cancelled))!;
    await send(cancelled.localActionId);
    const beforeCancel = await signed(cancelledId);
    await db.approval.update({ where: { id: cancelledId }, data: { status: "REJECTED", decidedAt: new Date() } });
    expect(await decide(cancelledId, beforeCancel)).toBe(false);
    expect(await audit(cancelledId)).toEqual([]);
    await db.run.update({ where: { id: runId }, data: { deadline: new Date(Date.now() + 1800) } });
    const expiring = { ...original, localActionId: randomUUID() };
    const expired = (await issue(expiring))!;
    await send(expiring.localActionId);
    const late = await signed(expired);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, late.payload.expiresAtMs - Date.now() + 20)));
    expect(await decide(expired, late)).toBe(false);
    expect(await audit(expired)).toEqual([]);
    await db.run.update({ where: { id: runId }, data: { deadline: null } });
    const last = { ...original, localActionId: randomUUID() };
    const finalId = (await issue(last))!;
    await send(last.localActionId);
    const check = () => runWithTenant(tenantId, () => readPairedDestination(transaction, finalId));
    expect((await check())?.keyId).toBe(pair.binding.keyId);
    const stale = await signed(finalId);
    expect((await pair.revoke()).status).toBe(200);
    expect(await decide(finalId, stale)).toBe(false);
    expect(await check()).toBeNull();
    expect(await audit(finalId)).toEqual([]);
    expect(await audit(id)).toEqual([{ ...facts, decision: "REJECTED" }]);
    expect(await (await receipt(id)).json()).toEqual(rejected);
    await db.companyMember.deleteMany({ where: { tenantId, companyId, userId } });
    expect((await receipt(id)).status).toBe(404);
    await expectExportDenied();
    expect((await pair.status()).status).toBe(403);
    expect(await authorized()).toBeNull();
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
