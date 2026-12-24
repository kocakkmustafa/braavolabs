import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { devicePairing as protocol, signedApproval } from "@braavo/core";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId, runWithTenant } from "../../lib/tenant-context";
import { enrollmentInput as pairInput } from "../../modules/device-pairing/contract";
import { fingerprint, possessionInput as pairPossession } from "../../modules/device-pairing/delegation-contract";
import { enrollmentInput, possessionInput } from "../../modules/device-pairing/watch-enrollment";
import { watchInput, type WatchGrant, type WatchReceipt } from "../../modules/device-pairing/watch-decision";

bindEnvToTestDb();

async function p256() {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    publicKey: Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex"),
    sign: async (message: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
      key.privateKey, new TextEncoder().encode(message))).toString("base64url"),
  };
}

// MOB-12 end to end with every switch ON, over the real routes and the real aicos_pairing role:
// a phone enrols by the pairing protocol, enrols a Watch with its own signature, and a Watch
// signature decides an execution grant that the consumer then accepts (or, refused, does not).
// Only the desktop's side (host, run, dispatched effect) is seeded.
it.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL)(
  "a Watch enrolled by the phone's signature decides a paired approval",
  async (test) => {
    const db = makeClient();
    // Part 2 of the schema (commit_watch_decision) arrives with its own batch.
    const [part2] = await db.$queryRaw<{ there: boolean }[]>`
      SELECT to_regprocedure('public.commit_watch_decision(text,text,text,text,text)') IS NOT NULL AS there`;
    if (!part2?.there) {
      await db.$disconnect();
      return test.skip();
    }
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
      "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS",
      "WATCH_DECISIONS", "WATCH_APPROVALS"]) vi.stubEnv(key, "true");
    const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL,
      transactionOptions: { maxWait: 30_000, timeout: 60_000 } });
    // Tenant bound per transaction from the request, as pairing-bootstrap does it.
    const transaction: AuthorityTransaction = (work) => pairing.$transaction(async (tx) => {
      const tenant = currentTenantId();
      if (!tenant) throw new Error("no tenant");
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenant}, true)`;
      return work(tx);
    });
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "mob12w");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    const { errorHandler } = await import("../../middleware/error");
    const { hashPassword } = await import("../../modules/auth/password-hash");
    const auth = await import("../../modules/auth/pairing-sessions");
    const { authRouter } = await import("../../modules/auth/auth.router");
    const { pairingRouter } = await import("../../modules/device-pairing/router");
    const { capturePairingHandle } = await import("../../modules/device-pairing/handle");
    const { watchDecisionRouter } = await import("../../modules/device-pairing/watch-router");
    const { configurePairedApprovals } = await import("../../modules/approval/paired-approval");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { auditCsv } = await import("../../modules/approval/audit-export-csv");
    const { pairedLink, verifyPairedChain } = await import("../../modules/approval/paired-chain");
    const { pairedOutbox, readPairedReview, commitPairedDecision } = await import("../../lib/paired-outbox");
    configurePairedApprovals(pairedOutbox(transaction));
    auth.configurePairingSessions((action) => db.$transaction(action));
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(capturePairingHandle);
    app.use(express.json());
    app.use("/auth", authRouter);
    app.use("/device-pairing/v1", pairingRouter(protocol, (action) => db.$transaction(action)));
    app.use("/watch", watchDecisionRouter());
    app.use("/approvals", approvalRouter);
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
      const post = (path: string, handle: string, body: unknown) => fetch(base + path, {
        method: "POST", body: JSON.stringify(body), headers: {
          "X-Forwarded-For": clientIp, "Content-Type": "application/json", "X-Forwarded-Proto": "https",
          ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}),
          Authorization: "Bearer " + jwt.sign({ ...account, role: "ADMIN" }, process.env.JWT_SECRET!) } });
      const json = async <T,>(answer: Promise<Response>, status = 200) => {
        const response = await answer;
        expect(response.status).toBe(status);
        return await response.json() as T;
      };

      // The phone, enrolled by the pairing protocol.
      const session = async (side: "phone" | "owner") => {
        const { handle } = await json<{ handle: string }>(post("/auth/pairing-session", "", { side, password }), 201);
        const { id: sessionId } = await db.pairingSession.findFirstOrThrow({ where: { ...account, side }, select: { id: true } });
        return { handle, scope: { ...account, sessionId } };
      };
      const owner = await session("owner");
      const phone = await session("phone");
      const pair = (path: string, handle: string, body: unknown) => json<Record<string, string>>(post("/device-pairing/v1/" + path, handle, body));
      const { qrText } = await pair("issue", owner.handle, {});
      const { challengeHash } = (await protocol.parsePairingQr(qrText!))!;
      const phoneKey = await p256();
      const binding = { deviceId: "phone:" + randomUUID().replaceAll("-", ""), keyId: "key:" + randomUUID().replaceAll("-", "") };
      const { intentId } = await pair("delegation/begin", phone.handle, { ...binding, publicKey: phoneKey.publicKey, qrText });
      await pair("delegation/prove", phone.handle, { intentId,
        signature: await phoneKey.sign(pairPossession(intentId!, challengeHash, { ...binding, publicKey: phoneKey.publicKey })) });
      await pair("delegation/review", owner.handle, { challengeHash });
      await pair("delegation/decide", owner.handle,
        { intentId, decision: "APPROVE", fingerprint: fingerprint(phoneKey.publicKey), password });
      await pair("enroll", phone.handle, { ...binding, confirmed: true, qrText,
        signature: await phoneKey.sign(pairInput(owner.scope, challengeHash, binding)) });

      // The Watch: enrolled by the phone key's signature and its own.
      const makeWatch = async () => ({ ...await p256(), watchDeviceId: "watch:" + randomUUID().replaceAll("-", ""),
        watchKeyId: "wkey:" + randomUUID().replaceAll("-", "") });
      type Watch = Awaited<ReturnType<typeof makeWatch>>;
      const enrolment = async (w: Watch, over: { by?: typeof phoneKey; held?: typeof phoneKey; inMs?: number; validForSec?: number } = {}) => {
        const e = { ...account, phoneDeviceId: binding.deviceId, phoneKeyId: binding.keyId, watchDeviceId: w.watchDeviceId,
          watchKeyId: w.watchKeyId, publicKey: w.publicKey, validForSec: over.validForSec ?? 86_400,
          expiresAtMs: Date.now() + (over.inMs ?? 90_000) };
        return { publicKey: w.publicKey, phonePublicKey: phoneKey.publicKey, watchDeviceId: w.watchDeviceId,
          watchKeyId: w.watchKeyId, validForSec: e.validForSec, expiresAtMs: e.expiresAtMs,
          phoneSignature: await (over.by ?? phoneKey).sign(enrollmentInput(e)),
          watchSignature: await (over.held ?? w).sign(possessionInput(e)) };
      };
      const watch = await makeWatch();
      const stranger = await p256();
      // A stolen access token and pairing handle enrol nothing without the phone's key.
      for (const refused of [await enrolment(watch, { by: stranger }), await enrolment(watch, { held: stranger }),
        await enrolment(watch, { by: watch }), await enrolment(watch, { inMs: -1_000 }), await enrolment(watch, { inMs: 300_000 }),
        { ...await enrolment(watch), validForSec: 90_000 }, { ...await enrolment(watch), watchKeyId: "wkey:" + "0".repeat(32) }])
        await json(post("/watch/keys", phone.handle, refused), 404);
      expect(await db.watchCredential.count({ where: { tenantId } })).toBe(0);
      const signedOnce = await enrolment(watch);
      await json(post("/watch/keys", owner.handle, signedOnce), 404);
      expect(await json(post("/watch/keys", phone.handle, signedOnce), 201)).toMatchObject({ watchKeyId: watch.watchKeyId, approvals: true });
      await json(post("/watch/keys", phone.handle, signedOnce), 404);
      expect(await db.watchCredential.findFirstOrThrow({ where: { tenantId, keyId: watch.watchKeyId } }))
        .toMatchObject({ phoneSignature: signedOnce.phoneSignature });

      // The desktop's side: a live host and one dispatched effect.
      const { changeWorkSession, joinWorkSession } = await import("../../lib/work-session");
      const { createRedisRegistryStore } = await import("../../modules/relay/registry-store");
      const { reserveComputer, reportComputer } = await import("../../modules/run/execution-assignment");
      const { dispatchEffect } = await import("../../modules/run/executor-dispatch");
      const { requestExecutionGrant, consumeExecutionGrant } = await import("../../modules/run/execution-grant");
      const relaySessionId = randomUUID();
      await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
        status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");
      const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, account, companyId));
      const data = { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId };
      const effect = async () => {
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
        await db.executorCredential.create({ data: { computerId: host.computerId, keyId: "k-" + host.computerId.slice(0, 8), tenantId, userId,
          publicKey: "04" + randomUUID().replace(/-/g, "").repeat(4) } });
        const assignmentId = (await reserveComputer({ ...account, sessionId, revision, runId: anchor.id, stepId, attempt }, host))!;
        expect(await reportComputer(host, assignmentId, 1, "running")).toBe(true);
        // The 15 s lease is not what is tested here; a slow machine must not end it.
        await db.executionAssignment.update({ where: { id: assignmentId }, data: { expiresAt: new Date(Date.now() + 120_000) } });
        const { effectId } = (await dispatchEffect(account, assignmentId))!;
        const runId = randomUUID();
        await db.run.create({ data: { ...data, id: runId, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
          deadline: new Date(Date.now() + 120_000) } });
        const record = await runWithTenant(tenantId, () => requestExecutionGrant(transaction, { owner: owner.scope, effectId,
          phone: { ...binding, challengeHash },
          attest: async () => ({ runId, companyId, pipelineId, surface: "desktop", relaySessionId, localActionId: randomUUID() }) }));
        const approvalId = record!.approvalId;
        const consume = () => runWithTenant(tenantId, () => consumeExecutionGrant(transaction, { owner: account, approvalId,
          effectId, computerId: host.computerId, connectionId: host.connectionId }));
        const finish = () => db.executionEffect.update({ where: { id: effectId },
          data: { settledAt: new Date(), outcome: "succeeded", resultHash: "c".repeat(64) } });
        return { approvalId, consume, finish, status: async () => {
          const { status, decidedChannel, decidedClientId } = await db.approval.findUniqueOrThrow({ where: { id: approvalId } });
          return { status, decidedChannel, decidedClientId };
        } };
      };
      const grantFor = (approvalId: string, w = watch) =>
        json<WatchGrant>(post("/watch/grants", phone.handle, { approvalId, watchKeyId: w.watchKeyId }), 201);
      const envelope = async (g: WatchGrant, decision: "APPROVED" | "REJECTED", w = watch) => ({ approvalId: g.approvalId,
        envelope: { protocol: "braavo.watch-decision", version: 1, algorithm: "ES256", payload: { ...g, decision },
          signature: await w.sign(watchInput(g, decision)) } });
      const byPhone = async (approvalId: string, decision: "APPROVED" | "REJECTED") =>
        runWithTenant(tenantId, async () => {
          const review = await transaction((tx) => readPairedReview(tx, phone.scope, approvalId));
          if (!review) return false;
          const payload = { ...owner.scope, deviceId: review.deviceId, keyId: review.keyId, nonce: review.nonce, approvalId, decision,
            runId: review.binding.runId, actionHash: review.binding.actionHash, actionId: review.binding.localActionId,
            expiresAtMs: review.binding.expiresAt.getTime() };
          const signature = await phoneKey.sign(signedApproval.signingInput(payload)!);
          return transaction((tx) => commitPairedDecision(tx, phone.scope, approvalId, decision,
            { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload, signature }));
        });
      const receipt = (approvalId: string) => json<Record<string, unknown>>(post("/approvals/paired/receipt", "", { approvalId }));
      const pending = { status: "PENDING", decidedChannel: null, decidedClientId: null };

      // 1. Without WATCH_APPROVALS a Watch can refuse but not allow; a refusal spends nothing.
      vi.stubEnv("WATCH_APPROVALS", "false");
      const one = await effect();
      const g1 = await grantFor(one.approvalId);
      await json(post("/watch/decisions", phone.handle, await envelope(g1, "APPROVED")), 404);
      expect(await one.status()).toEqual(pending);
      expect(await db.watchDecision.count({ where: { tenantId } })).toBe(0);
      const refusal = await json<WatchReceipt>(post("/watch/decisions", phone.handle, await envelope(g1, "REJECTED")));
      expect(refusal).toMatchObject({ approvalId: one.approvalId, decision: "REJECTED", committed: true });
      expect(await one.status()).toEqual({ status: "REJECTED", decidedChannel: "watch", decidedClientId: watch.watchDeviceId });
      expect(await one.consume()).toBeNull();
      expect(await byPhone(one.approvalId, "APPROVED")).toBe(false);
      await one.finish();

      // 2. With it, the Watch's yes is a decision the consumer accepts, once.
      vi.stubEnv("WATCH_APPROVALS", "true");
      const two = await effect();
      const g2 = await grantFor(two.approvalId);
      await json(post("/watch/decisions", phone.handle, await envelope(g2, "APPROVED", { ...watch, sign: stranger.sign })), 404);
      expect(await two.consume()).toBeNull();
      const signed = await envelope(g2, "APPROVED");
      const race = await Promise.all([1, 2].map(() => post("/watch/decisions", phone.handle, signed)));
      expect(race.map((r) => r.status).sort()).toEqual([200, 404]);
      const yes = await json<WatchReceipt>(post("/watch/receipt", phone.handle, { approvalId: two.approvalId }));
      expect(yes).toMatchObject({ decision: "APPROVED", committed: true, watchKeyId: watch.watchKeyId });
      expect(await two.status()).toEqual({ status: "APPROVED", decidedChannel: "watch", decidedClientId: watch.watchDeviceId });
      expect(await two.consume()).toBeInstanceOf(Date);
      expect(await two.consume()).toBeNull();
      await two.finish();

      // 3. A yes of a Watch revoked before the use authorises nothing any more.
      const three = await effect();
      const lost = await makeWatch();
      await json(post("/watch/keys", phone.handle, await enrolment(lost)), 201);
      await json(post("/watch/decisions", phone.handle, await envelope(await grantFor(three.approvalId, lost), "APPROVED", lost)));
      await json(post("/watch/keys/revoke", phone.handle, { watchKeyId: lost.watchKeyId, confirmed: true }));
      expect((await three.status()).status).toBe("APPROVED");
      expect(await three.consume()).toBeNull();
      await three.finish();

      // 4. The phone first: its decision stands, the Watch's live grant is worth nothing.
      const four = await effect();
      const g4 = await grantFor(four.approvalId);
      expect(await byPhone(four.approvalId, "APPROVED")).toBe(true);
      await json(post("/watch/decisions", phone.handle, await envelope(g4, "REJECTED")), 404);
      expect(await four.status()).toEqual({ status: "APPROVED", decidedChannel: "phone", decidedClientId: binding.deviceId });
      expect(await four.consume()).toBeInstanceOf(Date);
      await four.finish();

      // 5. A key enrolled before the signatures existed can do nothing.
      const five = await effect();
      const g5 = await grantFor(five.approvalId);
      await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
        db.$executeRaw`UPDATE watch_credentials SET phone_signature = NULL WHERE tenant_id = ${tenantId} AND key_id = ${watch.watchKeyId}`]);
      await json(post("/watch/decisions", phone.handle, await envelope(g5, "REJECTED")), 404);
      await json(post("/watch/grants", phone.handle, { approvalId: five.approvalId, watchKeyId: watch.watchKeyId }), 404);
      const [direct] = await runWithTenant(tenantId, () => transaction((tx) => tx.$queryRaw<{ r: string | null }[]>`
        SELECT public.commit_watch_decision(${g5.grantId}, ${tenantId}, ${watch.publicKey}, 'REJECTED', ${"A".repeat(86)}) AS r`));
      expect(direct).toEqual({ r: null });
      expect(await five.status()).toEqual(pending);

      // The audit names the Watch, in a protocol and a chain of its own; the phone's stays as it was.
      const watchReceipts = [await receipt(one.approvalId), await receipt(two.approvalId), await receipt(three.approvalId)];
      const phoneReceipt = await receipt(four.approvalId);
      expect(watchReceipts.map((r) => [r.protocol, r.decision])).toEqual([["braavo.watch-decision-audit", "REJECTED"],
        ["braavo.watch-decision-audit", "APPROVED"], ["braavo.watch-decision-audit", "APPROVED"]]);
      expect(phoneReceipt).toMatchObject({ protocol: "braavo.decision-audit", decision: "APPROVED" });
      expect(watchReceipts[0]!.deviceRef).not.toBe(phoneReceipt.deviceRef);
      expect(auditCsv(watchReceipts[0], "0".repeat(64)).split("\r\n")[1]).toMatch(/^braavo_v1_watch,single,/);
      expect(auditCsv(phoneReceipt, "0".repeat(64)).split("\r\n")[1]).toMatch(/^braavo_v1,single,/);
      const link = async (approvalId: string) => pairedLink.parse((await runWithTenant(tenantId, () => transaction((tx) =>
        tx.$queryRaw<{ link: unknown }[]>`SELECT public.read_paired_link(${tenantId}, ${approvalId}, ${userId}) AS link`)))[0]!.link);
      const links = [await link(one.approvalId), await link(two.approvalId), await link(three.approvalId)];
      expect(verifyPairedChain(links, links[2]!.head)).toBe(true);
      const alone = await link(four.approvalId);
      expect(alone.stream).not.toBe(links[0]!.stream);
      expect(verifyPairedChain([alone], alone.head)).toBe(true);
      expect(verifyPairedChain([...links, alone], { ...links[2]!.head, position: 4 })).toBe(false);

      // Off again: the routes are gone.
      vi.stubEnv("WATCH_DECISIONS", "false");
      await json(post("/watch/receipt", phone.handle, { approvalId: two.approvalId }), 404);
    } finally {
      server.close();
      await db.approval.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await dropTenants(db, [tenantId]);
      await Promise.all([pairing.$disconnect(), db.$disconnect(), prisma.$disconnect()]);
      redis.disconnect();
      vi.unstubAllEnvs();
    }
  },
  240_000,
);
