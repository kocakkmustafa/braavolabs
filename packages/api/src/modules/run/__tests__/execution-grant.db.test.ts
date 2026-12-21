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
import { canonicalAction } from "../../approval/exact-action";
import { PrismaClient, type Prisma } from "@prisma/client";
import { signedApproval } from "@braavo/core";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";

bindEnvToTestDb();

// BRA-235 MOB-02: an execution grant for one dispatched executor effect is
// sent by the authenticated owner session and live host to exactly one
// verified phone, recorded as sender and target, and decided by that phone.
// The decision alone dispatches, settles or consumes nothing.
it.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL)(
  "binds an execution grant to one effect and the one verified phone under the pairing role",
  async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
      "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS"])
      vi.stubEnv(key, "true");
    const db = makeClient();
    const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL });
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "g16");
    const { redis } = await import("../../../lib/redis");
    const { prisma } = await import("../../../lib/db");
    const { errorHandler } = await import("../../../middleware/error");
    const { hashPassword } = await import("../../auth/password-hash");
    const auth = await import("../../auth/pairing-sessions");
    const { authRouter } = await import("../../auth/auth.router");
    const { pairingRouter } = await import("../../device-pairing/router");
    const app = express();
    app.set("trust proxy", "loopback");
    const { capturePairingHandle } = await import("../../device-pairing/handle");
    app.use(capturePairingHandle);
    app.use(express.json());
    app.use("/auth", authRouter);
    app.use("/device-pairing/v1", pairingRouter(protocol, (action) => db.$transaction(action)));
    app.use(errorHandler);
    const clientIp = `2001:db8::${tenantId.slice(0, 8).replace(/(.{4})/, "$1:")}`;
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const userId = randomUUID();
      const account = { tenantId, userId };
      const password = randomUUID();
      await db.user.create({ data: { tenantId, id: userId, role: "ADMIN", email: userId + "@example.invalid",
        emailVerifiedAt: new Date(), passwordHash: await hashPassword(password, 4) } });
      await db.companyMember.create({ data: { tenantId, companyId, userId } });
      const request = (path: string, handle: string, body?: unknown) =>
        fetch(base + path, {
          method: body ? "POST" : "GET",
          body: JSON.stringify(body),
          headers: {
            "X-Forwarded-For": clientIp, "Content-Type": "application/json", "X-Forwarded-Proto": "https",
            ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}),
            Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "ADMIN" }, process.env.JWT_SECRET!),
          },
        });

      auth.configurePairingSessions((action) => db.$transaction(action));
      // Real enrollment of one phone through the pairing routes (G16).
      const pair = await (async () => {
        async function session(side: "phone" | "owner") {
          const response = await request("/auth/pairing-session", "", { side, password });
          expect(response.status).toBe(201);
          const { handle: secret } = (await response.json()) as { handle: string };
          const { id: sessionId } = await db.pairingSession.findFirstOrThrow({ where: { ...account, side }, select: { id: true } });
          return { secret, scope: { ...account, sessionId } };
        }
        const owner = await session("owner");
        const phone = await session("phone");
        const post = (path: string, handle: string, body: unknown) => request("/device-pairing/v1/" + path, handle, body);
        const issued = await post("issue", owner.secret, {});
        expect(issued.status).toBe(200);
        const { qrText } = (await issued.json()) as { qrText: string };
        const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
        const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
        const sign = async (message: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
          key.privateKey, new TextEncoder().encode(message))).toString("base64url");
        const binding = { deviceId: randomUUID(), keyId: randomUUID() };
        const intent = await post("delegation/begin", phone.secret, { ...binding, publicKey, qrText });
        expect(intent.status).toBe(200);
        const { intentId } = (await intent.json()) as { intentId: string };
        expect((await post("delegation/prove", phone.secret, { intentId,
          signature: await sign(possessionInput(intentId, challengeHash, { ...binding, publicKey })) })).status).toBe(200);
        expect((await post("delegation/review", owner.secret, { challengeHash })).status).toBe(200);
        expect((await post("delegation/decide", owner.secret,
          { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey), password })).status).toBe(200);
        expect((await post("enroll", phone.secret, { ...binding, confirmed: true, qrText,
          signature: await sign(enrollmentInput(owner.scope, challengeHash, binding)) })).status).toBe(200);
        return { owner: owner.scope, phone: phone.scope, publicKey, sign, binding, challengeHash };
      })();

      const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const { createRedisRegistryStore } = await import("../../relay/registry-store");
      const { reserveComputer, reportComputer } = await import("../execution-assignment");
      const { dispatchEffect, readSettlement } = await import("../executor-dispatch");
      const { readPairedReview, commitPairedDecision } = await import("../../../lib/paired-outbox");
      const { requestExecutionGrant, executionGrantAuthorizes, executionTool, consumeExecutionGrant } =
        await import("../execution-grant");
      const transaction: AuthorityTransaction = (work) =>
        pairing.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          return work(tx);
        });

      // Live desktop host (sender side of the delivery).
      const relaySessionId = randomUUID();
      await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
        status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");

      // Executing run, one running step, enrolled computer, acknowledged
      // assignment and one dispatched effect (MOB-04 #742 contract).
      const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, account, companyId));
      const data = { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId };
      const anchor = await db.$transaction(async (tx) => {
        await joinWorkSession(tx, account, companyId, sessionId);
        return tx.run.create({ data: { ...data, trigger: "manual", status: "PENDING" } });
      });
      await db.run.update({ where: { id: anchor.id }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const { id: stepId } = await db.runStep.create({ data: { runId: anchor.id, stepIndex: 0, name: "fixture",
        reasoning: "test", status: "RUNNING", startedAt: attempt, input: { task: "synthetic" } } });
      const revision = Number((await db.workSession.findUniqueOrThrow({ where: { id: sessionId } })).revision);
      const host = { ...account, computerId: randomUUID(), connectionId: randomUUID() };
      await db.executorCredential.create({ data: { computerId: host.computerId, keyId: "k1", tenantId, userId,
        publicKey: "04" + randomUUID().replace(/-/g, "").repeat(4) } });
      const assignmentId = (await reserveComputer({ ...account, sessionId, revision, runId: anchor.id, stepId, attempt }, host))!;
      expect(await reportComputer(host, assignmentId, 1, "running")).toBe(true);
      const dispatched = (await dispatchEffect(account, assignmentId))!;
      expect(dispatched.effectId).toEqual(expect.any(String));

      const approvalRun = async (id = randomUUID()) => {
        await db.run.create({ data: { ...data, id, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
          deadline: new Date(Date.now() + 120_000) } });
        return id;
      };
      const ask = (over: { runId?: string; phone?: Partial<typeof expectedPhone>; localActionId?: string; effectId?: string } = {}) =>
        runWithTenant(tenantId, async () => {
          const runId = over.runId ?? await approvalRun();
          return requestExecutionGrant(transaction, {
            owner: pair.owner, effectId: over.effectId ?? dispatched.effectId, phone: { ...expectedPhone, ...over.phone },
            attest: async () => ({ runId, companyId, pipelineId, surface: "desktop", relaySessionId,
              localActionId: over.localActionId ?? randomUUID() }),
          }).then(record => ({ record, runId }));
        });
      const expectedPhone = { ...pair.binding, challengeHash: pair.challengeHash };

      // Refusals before anything is issued.
      expect((await ask({ phone: { deviceId: randomUUID() } })).record).toBeNull();
      expect((await ask({ phone: { challengeHash: "0".repeat(64) } })).record).toBeNull();
      expect((await ask({ runId: anchor.id })).record).toBeNull();
      expect((await ask({ runId: await approvalRun("pr16_" + randomUUID()) })).record).toBeNull();
      expect((await ask({ effectId: randomUUID() })).record).toBeNull();
      expect(await db.approval.count({ where: { tenantId } })).toBe(0);

      // One grant: sender and target record, one outbox row to the one phone.
      const { record, runId } = await ask({ localActionId: "act-1" });
      expect(record).toMatchObject({
        effect: { effectId: dispatched.effectId, effectHash: dispatched.effectHash, assignmentId, computerId: host.computerId },
        sender: { userId, ownerSessionId: pair.owner.sessionId, relaySessionId, surface: "desktop" },
        target: { phoneSessionId: pair.phone.sessionId, ...pair.binding, publicKey: pair.publicKey },
      });
      const approvalId = record!.approvalId;
      expect(await db.pairedOutbox.count({ where: { tenantId } })).toBe(1);
      expect(await db.pairedApproval.findUniqueOrThrow({ where: { approvalId } })).toMatchObject({
        ownerSessionId: pair.owner.sessionId, phoneSessionId: pair.phone.sessionId, publicKey: pair.publicKey,
        relaySessionId, localTaskId: assignmentId, localActionId: "act-1", runId, claimedAt: expect.any(Date),
      });
      // The same local action cannot be issued twice, and a second grant for
      // the same assignment (so the same effect) is refused while one is live.
      expect((await ask({ localActionId: "act-1" })).record).toBeNull();
      expect((await ask({ localActionId: "act-2" })).record).toBeNull();
      expect(await db.approval.count({ where: { tenantId } })).toBe(1);
      expect(await db.activityLog.count({ where: { tenantId, action: "approval.requested", resourceId: approvalId } })).toBe(1);
      // Flag off refuses even with a live phone.
      vi.stubEnv("EXECUTION_GRANTS", "false");
      expect((await ask({ localActionId: "act-3" })).record).toBeNull();
      vi.stubEnv("EXECUTION_GRANTS", "true");

      // Only the phone session reads the review; it is the execution tool.
      expect(await runWithTenant(tenantId, () => transaction((tx) => readPairedReview(tx, pair.owner, approvalId)))).toBeNull();
      const review = (await runWithTenant(tenantId, () => transaction((tx) => readPairedReview(tx, pair.phone, approvalId))))!;
      expect(review.action.toolName).toBe(executionTool);
      const readback = await readSettlement(account, dispatched.effectId);
      expect(executionGrantAuthorizes(canonicalAction(review.action),
        { tenantId, approvalRunId: runId, actionHash: record!.actionHash, readback })).toBe(true);

      // The phone signs; the decision is committed once.
      const payload = { ...pair.owner, deviceId: review.deviceId, keyId: review.keyId, nonce: review.nonce, approvalId,
        decision: "APPROVED", runId, actionHash: record!.actionHash, actionId: "act-1",
        expiresAtMs: review.binding.expiresAt.getTime() };
      const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload,
        signature: await pair.sign(signedApproval.signingInput(payload)!) };
      const consume = (over: { computerId?: string; connectionId?: string; approvalId?: string } = {}) =>
        runWithTenant(tenantId, () => consumeExecutionGrant(transaction, { owner: account, approvalId,
          effectId: dispatched.effectId, computerId: host.computerId, connectionId: host.connectionId, ...over }));
      // Undecided: nothing to consume.
      expect(await consume()).toBeNull();
      const decide = () => runWithTenant(tenantId, () => transaction((tx) =>
        commitPairedDecision(tx, pair.phone, approvalId, "APPROVED", envelope)));
      expect(await decide()).toBe(true);
      expect(await decide()).toBe(false);

      // Approval is not execution: nothing consumed, settled or re-dispatched.
      expect(await db.approval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: "APPROVED", consumedAt: null });
      expect((await readSettlement(account, dispatched.effectId))?.status).toBe("unknown");
      expect(await dispatchEffect(account, assignmentId)).toBeNull();

      // MOB-02 b: once-only consume through the pairing role's definer.
      // Keep the assignment lease (15 s) live for the rest of the test, so a
      // slow runner cannot turn the positive consume below into a timeout.
      await db.executionAssignment.update({ where: { id: assignmentId }, data: { expiresAt: new Date(Date.now() + 120_000) } });
      // Another connection or computer, flag off, or the runtime role refuses.
      expect(await consume({ connectionId: randomUUID() })).toBeNull();
      expect(await consume({ computerId: randomUUID() })).toBeNull();
      vi.stubEnv("EXECUTION_GRANTS", "false");
      expect(await consume()).toBeNull();
      vi.stubEnv("EXECUTION_GRANTS", "true");
      // The exact stored review straight into the definer: another actor or
      // computer gets NULL even as aicos_pairing.
      const exact = canonicalAction(review.action);
      type Run = (work: (tx: Prisma.TransactionClient) => Promise<Date | null>) => Promise<Date | null>;
      const viaPairing: Run = (work) => pairing.$transaction(work);
      const viaRuntime: Run = (work) => prisma.$transaction(work);
      const definer = (run: Run, actor: string, computer: string) =>
        run(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          const [row] = await tx.$queryRaw<{ deadline: Date | null }[]>`SELECT public.consume_execution_grant(${tenantId},
            ${actor},${approvalId},${exact},${computer}::uuid,${host.connectionId}::uuid) AS deadline`;
          return row?.deadline ?? null;
        });
      expect(await definer(viaPairing, randomUUID(), host.computerId)).toBeNull();
      expect(await definer(viaPairing, userId, randomUUID())).toBeNull();
      // The runtime role: owner run is not aicos_pairing (NULL); the aicos_app
      // run has no EXECUTE (permission denied).
      if (process.env.TEST_RUNTIME_DATABASE_URL)
        await expect(definer(viaRuntime, userId, host.computerId)).rejects.toThrow(/permission denied for function consume_execution_grant/);
      else expect(await definer(viaRuntime, userId, host.computerId)).toBeNull();
      expect(await db.approval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ consumedAt: null });
      // The owner's committing pairing executor stamps once; replay refused.
      const horizon = await consume();
      expect(horizon).toBeInstanceOf(Date);
      expect(horizon!.getTime()).toBeGreaterThan(Date.now());
      const consumed = await db.approval.findUniqueOrThrow({ where: { id: approvalId } });
      expect(consumed.consumedAt).toBeInstanceOf(Date);
      expect(await consume()).toBeNull();
      expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId } })).consumedAt).toEqual(consumed.consumedAt);
      expect(await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM execution_grant_consumptions
        WHERE effect_id = ${dispatched.effectId}::uuid AND approval_id = ${approvalId}`).toEqual([{ n: 1 }]);
      // Consuming hands nothing over by itself: the effect is still unknown.
      expect((await readSettlement(account, dispatched.effectId))?.status).toBe("unknown");

      // A settled effect cannot be granted; nor can any effect once the phone is revoked.
      await db.executionEffect.update({ where: { id: dispatched.effectId },
        data: { settledAt: new Date(), outcome: "succeeded", resultHash: "c".repeat(64) } });
      expect(executionGrantAuthorizes(canonicalAction(review.action), { tenantId, approvalRunId: runId,
        actionHash: record!.actionHash, readback: await readSettlement(account, dispatched.effectId) })).toBe(false);
      expect((await ask()).record).toBeNull();
      await db.deviceCredential.updateMany({ where: { tenantId, userId }, data: { revokedAt: new Date() } });
      await db.executionEffect.update({ where: { id: dispatched.effectId }, data: { settledAt: null, outcome: null, resultHash: null } });
      expect((await ask()).record).toBeNull();
      expect(await db.pairedOutbox.count({ where: { tenantId } })).toBe(1);
    } finally {
      server.close();
      await db.approval.deleteMany({ where: { tenantId } });
      await dropTenants(db, [tenantId]);
      await Promise.all([pairing.$disconnect(), db.$disconnect(), prisma.$disconnect()]);
      redis.disconnect();
      vi.unstubAllEnvs();
    }
  },
  120000,
);
