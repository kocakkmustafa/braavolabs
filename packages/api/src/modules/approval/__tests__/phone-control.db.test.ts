import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import { signedApproval } from "@braavo/core";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";
import { enrollmentInput } from "../../device-pairing/contract";
import { fingerprint, possessionInput } from "../../device-pairing/delegation-contract";

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("../../pipeline/runner", async original => ({ ...await original<typeof import("../../pipeline/runner")>(), enqueueRun: enqueue }));

bindEnvToTestDb();
const BOT = "7003";

// OTO-02 (BRA-508), the whole path with every switch ON: a phone enrolled through the pairing routes asks for a waiting
// n8n control, reviews and signs it, and a loopback n8n gets the order once. Real authority, pairing role, runtime role.
it.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL)(
  "carries a control signed on the paired phone to n8n once, and nothing after its expiry",
  async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
      "MCP_RUN_AUTHORITY", "N8N_RUN_AUTHORITY", "EXTERNAL_RETRY_STOP", "EXTERNAL_ALLOW_INSECURE_HTTP"]) vi.stubEnv(key, "true");
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    const db = makeClient();
    const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL });
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "oto02-phone");
    const { redis } = await import("../../../lib/redis");
    const { prisma } = await import("../../../lib/db");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { errorHandler } = await import("../../../middleware/error");
    const { hashPassword } = await import("../../auth/password-hash");
    const auth = await import("../../auth/pairing-sessions");
    const { authRouter } = await import("../../auth/auth.router");
    const { pairingRouter } = await import("../../device-pairing/router");
    const { capturePairingHandle } = await import("../../device-pairing/handle");
    const { approvalRouter } = await import("../router");
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(capturePairingHandle);
    app.use(express.json());
    const calls: string[] = [];
    app.post("/api/v1/workflows/:id/:verb", (req, res) => { calls.push(`${req.params.id}/${req.params.verb}`); res.json({ id: req.params.id }); });
    app.use("/auth", authRouter);
    app.use("/device-pairing/v1", pairingRouter(protocol, (action) => db.$transaction(action)));
    app.use("/approvals", approvalRouter);
    app.use("/runs", (await import("../../run/router")).runRouter);
    app.use("/telegram", (await import("../../telegram/router")).telegramRouter({ botId: BOT, secret: randomUUID() }));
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
      for (const user of [userId, peer]) {
        await db.user.create({ data: { tenantId, id: user, role: "ADMIN", email: user + "@example.invalid",
          emailVerifiedAt: new Date(), passwordHash: await hashPassword(password, 4) } });
        await db.companyMember.create({ data: { tenantId, companyId, userId: user } });
      }
      const request = (path: string, handle: string, body: unknown) =>
        fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: {
          "X-Forwarded-For": clientIp, "Content-Type": "application/json", "X-Forwarded-Proto": "https",
          ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}),
          Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "ADMIN" }, process.env.JWT_SECRET!) } });

      auth.configurePairingSessions((action) => db.$transaction(action));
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
        const { qrText } = (await (await post("issue", owner.secret, {})).json()) as { qrText: string };
        const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
        const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
        const sign = async (message: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
          key.privateKey, new TextEncoder().encode(message))).toString("base64url");
        const binding = { deviceId: randomUUID(), keyId: randomUUID() };
        const { intentId } = (await (await post("delegation/begin", phone.secret, { ...binding, publicKey, qrText })).json()) as { intentId: string };
        expect((await post("delegation/prove", phone.secret, { intentId,
          signature: await sign(possessionInput(intentId, challengeHash, { ...binding, publicKey })) })).status).toBe(200);
        expect((await post("delegation/review", owner.secret, { challengeHash })).status).toBe(200);
        expect((await post("delegation/decide", owner.secret,
          { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey), password })).status).toBe(200);
        expect((await post("enroll", phone.secret, { ...binding, confirmed: true, qrText,
          signature: await sign(enrollmentInput(owner.scope, challengeHash, binding)) })).status).toBe(200);
        return { ownerHandle: owner.secret, handle: phone.secret, phoneScope: phone.scope, sign };
      })();

      const { createRedisRegistryStore } = await import("../../relay/registry-store");
      const { commitPairedDecision, pairedOutbox } = await import("../../../lib/paired-outbox");
      const { configureCredentialExecutor } = await import("../../../lib/device-credential-store");
      const { configurePairedApprovals } = await import("../paired-approval");
      const { settlePhoneControl } = await import("../phone-control");
      const { computeActionHash } = await import("../exact-action");
      const { pinN8n } = await import("../../external/n8n-approval");
      const { controlBinding } = await import("../../external/webhook");
      const { encrypt } = await import("../../../lib/encryption");
      const { credentialsAad } = await import("../../external/poller");
      const { sweepLostRejections, sweepLostResumes, RESUME_GRACE_MS } = await import("../../run/approval-resume-sweeper");
      const transaction: AuthorityTransaction = (work) =>
        pairing.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          return work(tx);
        }, { timeout: 20_000 });
      configureCredentialExecutor(transaction);
      configurePairedApprovals(pairedOutbox(transaction));

      const agent = await db.agent.create({ data: { companyId, name: "Ops", role: "ops", systemPrompt: "t", tools: [] } });
      const connId = randomUUID();
      await db.externalConnection.create({ data: { id: connId, tenantId, companyId, platform: "N8N", label: "synthetic",
        baseUrl: base, encryptedCredentials: encrypt("synthetic", credentialsAad(tenantId, connId)) } });

      // A manual run of `owner` that waits for the agent's pinned control request.
      const waiting = async (action = "PAUSE", owner = userId) => {
        const runId = randomUUID();
        await db.$transaction(async tx => {
          await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${owner}, true)`;
          await tx.run.create({ data: { id: runId, pipelineId, tenantId, workspaceId: companyId, status: "PENDING", ownerUserId: owner, trigger: "manual" } });
        });
        const step = await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "t" } });
        await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
        const conn = await db.externalConnection.findUniqueOrThrow({ where: { id: connId } });
        const id = randomUUID();
        const targetId = "wf-" + id.slice(0, 8);
        const n8n = action === "TRIGGER" ? null : await runWithTenant(tenantId, () => pinN8n(conn, { approvalId: id, tenantId, companyId,
          runId, runStepId: step.id, connectionId: connId, action, targetId }));
        if (action === "PAUSE" || action === "RESUME") expect(n8n).not.toBeNull();
        await db.approval.create({ data: { id, runId, tenantId, type: "EXTERNAL_CONTROL", description: "control",
          metadata: { toolName: "external_control", connectionId: connId, action, targetId, binding: controlBinding(conn), ...(n8n ? { n8n } : {}) } as never,
          expiresAt: new Date(Date.now() + 5 * 60_000) } });
        return { id, runId, targetId, stepId: step.id, n8n };
      };
      const open = async (id: string, handle = pair.handle) => {
        const response = await request(`/approvals/${id}/paired/control`, handle, {});
        return response.status === 200 ? (await response.json() as { approvalId: string }).approvalId : response.status;
      };
      const review = async (id: string) => {
        const response = await request(`/approvals/${id}/paired/review`, pair.handle, {});
        expect(response.status).toBe(200);
        return await response.json() as { fields: Record<string, unknown>; action: { input: Record<string, unknown> } };
      };
      const signed = async (id: string, decision: "APPROVED" | "REJECTED") => {
        const { fields } = await review(id);
        const payload = { ...fields, decision };
        return { confirmed: true, decision, envelope: { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload,
          signature: await pair.sign(signedApproval.signingInput(payload)!) } };
      };
      const decide = async (id: string, body: unknown) => (await request(`/approvals/${id}/paired/decide`, pair.handle, body)).status;
      const approval = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
      const run = (id: string) => db.run.findUniqueOrThrow({ where: { id } });
      const mark = async (id: string) => (await db.activityLog.findFirst({ where: { tenantId, resource: "approval", resourceId: id,
        action: { in: ["approval.approved", "approval.rejected"] } } }))?.details as Record<string, unknown> | undefined;
      // ONY-13: the decision file of a control says what the phone signed, not that nothing was signed.
      const file = async (approvalId: string) => {
        vi.stubEnv("APPROVAL_SESSION_STAMP", "true");
        const response = await request("/approvals/paired/audit-export", "", { approvalId, challenge: "a".repeat(64) });
        vi.stubEnv("APPROVAL_SESSION_STAMP", "false");
        if (response.status !== 200) return response.status;
        const [head, row] = (await response.text()).split("\r\n").map(line => line.split(","));
        return Object.fromEntries(head!.map((name, i) => [name, row![i]]));
      };
      const byPhone = { channel: "phone", signed: "signed", device: expect.stringMatching(/^ref_[0-9a-f]{32}$/), session: "none" };
      const told = async (runId: string) => (await db.steeringMessage.findMany({ where: { runId } })).map(m => m.content);
      const anchors = () => db.run.count({ where: { tenantId, id: { startsWith: "pex_" }, status: "WAITING_APPROVAL" } });
      const reset = () => { calls.length = 0; enqueue.mockReset().mockResolvedValue(undefined); };
      reset();

      // Refused before anything exists: no live computer, a switch off, the owner's handle, another person's run,
      // actions the signed path does not carry. The ordinary card stays as it was.
      const first = await waiting();
      expect(await open(first.id)).toBe(404);
      const registry = createRedisRegistryStore(redis as never);
      const relaySessionId = randomUUID();
      const session = { ...account, sessionId: relaySessionId, surface: "desktop" as const, status: "active" as const,
        createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } };
      await registry.save({ ...session, sessionId: randomUUID(), userId: peer }, "create");
      expect(await open(first.id)).toBe(404);
      await registry.save(session, "create");
      for (const key of ["PAIRING_PASSWORD_SESSIONS", "PAIRED_PHONE_DECISIONS", "PAIRED_APPROVAL_OUTBOX", "EXACT_ACTION_APPROVAL"]) {
        vi.stubEnv(key, "false");
        expect(await open(first.id)).toBe(404);
        vi.stubEnv(key, "true");
      }
      expect(await open(first.id, pair.ownerHandle)).toBe(404);
      expect(await open(first.id, "")).toBe(404);
      expect(await open((await waiting("PAUSE", peer)).id)).toBe(404);
      for (const action of ["TRIGGER", "RETRY", "STOP"]) expect(await open((await waiting(action)).id)).toBe(404);
      expect(await db.pairedApproval.count({ where: { tenantId } })).toBe(0);
      expect(await anchors()).toBe(0);
      expect(await approval(first.id)).toMatchObject({ status: "PENDING" });

      // The phone reviews exactly the stored request; asked twice it is the same grant.
      const grant = await open(first.id) as string;
      expect(grant).toMatch(/^p16_/);
      expect(await open(first.id)).toBe(grant);
      expect((await approval(grant)).expiresAt!.getTime()).toBeLessThanOrEqual((await approval(first.id)).expiresAt!.getTime());
      const shown = await review(grant);
      expect(shown.action).toEqual({ toolName: "external_control.n8n.v1", amountUsd: null, input: {
        approvalId: first.id, runId: first.runId, connectionId: connId, action: "PAUSE", targetId: first.targetId,
        binding: ((await approval(first.id)).metadata as Record<string, unknown>).binding, runStepId: first.stepId, revision: first.n8n!.revision,
        localTaskId: first.id, relaySessionId, localActionId: shown.fields.actionId } });

      // Signed once: decided, sent once, the run continues, its job is queued once.
      const yes = await signed(grant, "APPROVED");
      expect(await decide(grant, { ...yes, envelope: { ...yes.envelope, signature: await pair.sign("other") } })).toBe(404);
      expect(await approval(first.id)).toMatchObject({ status: "PENDING" });
      expect(await decide(grant, yes)).toBe(200);
      expect(calls).toEqual([`${first.targetId}/deactivate`]);
      expect(await approval(first.id)).toMatchObject({ status: "APPROVED", decidedBy: userId, consumedAt: expect.any(Date) });
      expect(await approval(grant)).toMatchObject({ status: "APPROVED", consumedAt: expect.any(Date) });
      expect(await run(first.runId)).toMatchObject({ status: "RUNNING" });
      expect(enqueue.mock.calls).toEqual([[first.runId, { jobId: "approval-" + first.id }]]);
      expect(await mark(first.id)).toMatchObject({ runId: first.runId, channel: "phone", phoneApprovalId: grant, resume: "queued" });
      expect(await told(first.runId)).toEqual([expect.stringContaining("External control PAUSE executed")]);
      expect((await run((await approval(grant)).runId)).status).toBe("CANCELLED");
      // The same signed answer again, and a new question about it: nothing.
      expect(await decide(grant, yes)).toBe(404);
      expect(await open(first.id)).toBe(404);
      expect(calls).toHaveLength(1);

      // The same with the run state machine on, and a resume.
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
      reset();
      const second = await waiting("RESUME");
      const secondGrant = await open(second.id) as string;
      expect(await decide(secondGrant, await signed(secondGrant, "APPROVED"))).toBe(200);
      expect(calls).toEqual([`${second.targetId}/activate`]);
      expect(await run(second.runId)).toMatchObject({ status: "RUNNING", state: "RUNNING" });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(await approval(second.id)).toMatchObject({ decidedChannel: null, decidedClientId: null });
      expect(await file(second.id)).toMatchObject({ ...byPhone, decision: "APPROVED" });
      // The grant that it names is not the one that this control spent, or cannot be read: no file instead of a guess.
      const named = await db.activityLog.findFirstOrThrow({ where: { tenantId, resourceId: second.id, action: "approval.approved" } });
      for (const phoneApprovalId of [grant, "p16_" + randomUUID()]) {
        await db.activityLog.update({ where: { id: named.id }, data: { details: { ...named.details as object, phoneApprovalId } } });
        expect(await file(second.id)).toBe(404);
      }
      await db.activityLog.update({ where: { id: named.id }, data: { details: named.details as object } });

      // Another question of the run is still open: the order goes out, the run keeps waiting for that one.
      reset();
      const gated = await waiting();
      const gate = await db.approval.create({ data: { runId: gated.runId, tenantId, type: "SPEND", description: "other" } });
      const gatedGrant = await open(gated.id) as string;
      expect(await decide(gatedGrant, await signed(gatedGrant, "APPROVED"))).toBe(200);
      expect(calls).toHaveLength(1);
      expect(await run(gated.runId)).toMatchObject({ status: "WAITING_APPROVAL" });
      expect(enqueue).not.toHaveBeenCalled();
      expect((await mark(gated.id))?.resume).toBe("not_started");
      await db.approval.delete({ where: { id: gate.id } });
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");

      // A no: the run is cancelled, nothing is sent.
      reset();
      const refused = await waiting();
      const refusedGrant = await open(refused.id) as string;
      expect(await decide(refusedGrant, await signed(refusedGrant, "REJECTED"))).toBe(200);
      expect(await approval(refused.id)).toMatchObject({ status: "REJECTED", decidedBy: userId, consumedAt: null });
      expect((await run(refused.runId)).status).toBe("CANCELLED");
      expect(await mark(refused.id)).not.toHaveProperty("resume");
      expect(await mark(refused.id)).toMatchObject({ cancel: "done" });
      expect(await file(refused.id)).toMatchObject({ ...byPhone, decision: "REJECTED" });

      // AJS-10: the same decision asked for from the linked Telegram chat. `ask` stores what the webhook stores for a yes or a no.
      const chatId = String(5_000_000 + Math.floor(Math.random() * 1_000_000_000));
      const linkChat = () => db.telegramLink.create({ data: { ...account, botId: BOT, chatId, senderId: chatId,
        phoneSessionId: pair.phoneScope.sessionId, verifiedAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 600_000) } });
      let link = await linkChat();
      const ask = async (approvalId: string, operation: "APPROVED" | "REJECTED") => {
        const updateId = randomUUID();
        await db.telegramUpdate.create({ data: { tenantId, botId: BOT, updateId, linkId: link.id, chatType: "private",
          issuedAt: new Date(), message: operation, operation, companyId, approvalId } });
        return updateId;
      };
      const message = (updateId: string) => db.telegramUpdate.findUniqueOrThrow({
        where: { tenantId_botId_updateId: { tenantId, botId: BOT, updateId } }, select: { consumedAt: true, outcome: true } });
      const chatDecide = async (updateId: string, body: object) =>
        (await request("/telegram/decide", pair.handle, { ...body, updateId })).status;

      // A yes: only the phone's signature counts, then the order goes out once and the run continues.
      reset();
      const chat = await waiting();
      const chatGrant = await open(chat.id) as string;
      const chatYes = await signed(chatGrant, "APPROVED");
      const asked = await ask(chatGrant, "APPROVED");
      // While something else holds the message, the decision cannot begin: it answers "try again" instead of a refusal, and the message stays usable.
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT 1 FROM telegram_updates WHERE tenant_id = ${tenantId} AND update_id = ${asked} FOR UPDATE`;
        expect(await chatDecide(asked, chatYes)).toBe(503);
      }, { timeout: 30_000 });
      expect(await message(asked)).toEqual({ consumedAt: null, outcome: null });
      expect(await approval(chat.id)).toMatchObject({ status: "PENDING", decidedBy: null });
      expect(await approval(chatGrant)).toMatchObject({ status: "PENDING", decidedBy: null });
      expect(calls).toEqual([]);
      // The same signed answer again is taken.
      expect(await chatDecide(asked, chatYes)).toBe(200);
      expect(calls).toEqual([`${chat.targetId}/deactivate`]);
      expect(await approval(chat.id)).toMatchObject({ status: "APPROVED", decidedBy: userId, consumedAt: expect.any(Date) });
      expect(await run(chat.runId)).toMatchObject({ status: "RUNNING" });
      expect(enqueue.mock.calls).toEqual([[chat.runId, { jobId: "approval-" + chat.id }]]);
      expect(await mark(chat.id)).toMatchObject({ channel: "phone", phoneApprovalId: chatGrant, resume: "queued" });
      expect(await message(asked)).toEqual({ consumedAt: expect.any(Date), outcome: "approved" });
      // Once more, here and on the ordinary way: nothing.
      expect(await chatDecide(asked, chatYes)).toBe(404);
      expect(await decide(chatGrant, chatYes)).toBe(404);
      expect(calls).toHaveLength(1);

      // A no: the run is cancelled, nothing is sent.
      reset();
      const chatNo = await waiting();
      const chatNoGrant = await open(chatNo.id) as string;
      const no = await signed(chatNoGrant, "REJECTED");
      expect(await chatDecide(await ask(chatNoGrant, "REJECTED"), no)).toBe(200);
      expect(await approval(chatNo.id)).toMatchObject({ status: "REJECTED", decidedBy: userId, consumedAt: null });
      expect((await run(chatNo.runId)).status).toBe("CANCELLED");

      // A wrong signature is a refusal: it closes the message, and nobody is told to try again.
      const forged = await waiting();
      const forgedGrant = await open(forged.id) as string;
      const forgedYes = await signed(forgedGrant, "APPROVED");
      const forgedAsk = await ask(forgedGrant, "APPROVED");
      expect(await chatDecide(forgedAsk, { ...forgedYes, envelope: { ...forgedYes.envelope, signature: await pair.sign("other") } })).toBe(404);
      expect(await message(forgedAsk)).toEqual({ consumedAt: expect.any(Date), outcome: "refused" });
      expect(await approval(forged.id)).toMatchObject({ status: "PENDING", decidedBy: null });
      // An unlinked chat: refused although the message was never used, and it stays unused.
      const unlinkedAsk = await ask(forgedGrant, "APPROVED");
      await db.telegramLink.update({ where: { id: link.id }, data: { revokedAt: new Date() } });
      expect(await chatDecide(unlinkedAsk, forgedYes)).toBe(404);
      expect(await message(unlinkedAsk)).toEqual({ consumedAt: null, outcome: null });
      expect(await approval(forged.id)).toMatchObject({ status: "PENDING", decidedBy: null });
      expect((await request(`/approvals/${forged.id}/decide`, "", { decision: "REJECTED" })).status).toBe(200);
      expect(enqueue).not.toHaveBeenCalled();
      expect(calls).toEqual([]);

      // Signed, but the control lapsed before it arrived: the signature is not kept either.
      const late = await waiting();
      const lateGrant = await open(late.id) as string;
      const lateYes = await signed(lateGrant, "APPROVED");
      await db.approval.update({ where: { id: late.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect(await decide(lateGrant, lateYes)).toBe(404);
      expect(await approval(late.id)).toMatchObject({ status: "PENDING", decidedBy: null });
      expect(await approval(lateGrant)).toMatchObject({ status: "PENDING", decidedBy: null });
      expect(await mark(late.id)).toBeUndefined();
      expect(await open(late.id)).toBe(404);
      expect((await run(late.runId)).status).toBe("WAITING_APPROVAL");

      // A control that waits (APPROVALS_WAIT), days old and without a date: with the switch OFF nobody can ask for it.
      reset();
      const old = await waiting();
      await db.approval.update({ where: { id: old.id }, data: { expiresAt: null, openEnded: true, createdAt: new Date(Date.now() - 5 * 86_400_000) } });
      expect(await open(old.id)).toBe(404);
      expect(await approval(old.id)).toMatchObject({ expiresAt: null });
      vi.stubEnv("APPROVALS_WAIT", "true");
      // Not marked and lapsed: the switch alone gives it nothing.
      expect(await open(late.id)).toBe(404);
      // Asked at the same moment: one grant, and the control has its minutes from now.
      const oldAnswers = await Promise.all([1, 2, 3].map(() => open(old.id)));
      const oldGrants = [...new Set(oldAnswers.filter(a => typeof a === "string"))] as string[];
      expect(oldGrants).toHaveLength(1);
      const minutes = (await approval(old.id)).expiresAt!.getTime() - Date.now();
      expect(minutes).toBeGreaterThan(4 * 60_000);
      expect(minutes).toBeLessThanOrEqual(5 * 60_000 + 2_000);
      // Signed, then the minutes pass: the signature is refused, the control still waits, and asking again gives a new grant.
      const lapsedYes = await signed(oldGrants[0], "APPROVED");
      const lapsedRun = (await approval(oldGrants[0])).runId;
      const past = new Date(Date.now() - 1000);
      await db.approval.update({ where: { id: old.id }, data: { expiresAt: past } });
      await db.run.update({ where: { id: lapsedRun }, data: { deadline: past } });
      expect(await decide(oldGrants[0], lapsedYes)).toBe(404);
      expect(await approval(old.id)).toMatchObject({ status: "PENDING", decidedBy: null, openEnded: true });
      await db.$executeRaw`UPDATE paired_approvals SET revoked_at = clock_timestamp() WHERE approval_id = ${oldGrants[0]}`;
      const again = await open(old.id) as string;
      expect(again).toMatch(/^p16_/);
      expect(again).not.toBe(oldGrants[0]);
      expect(await run(lapsedRun)).toMatchObject({ status: "CANCELLED", idempotencyKey: null });
      // The control has fresh minutes now; the first signature is still worth nothing.
      expect(await decide(oldGrants[0], lapsedYes)).toBe(404);
      expect(await approval(old.id)).toMatchObject({ status: "PENDING" });
      expect(calls).toEqual([]);
      expect(await decide(again, await signed(again, "APPROVED"))).toBe(200);
      expect(calls).toEqual([`${old.targetId}/deactivate`]);
      expect(await approval(old.id)).toMatchObject({ status: "APPROVED", decidedBy: userId, consumedAt: expect.any(Date) });
      expect((await run(old.runId)).status).toBe("RUNNING");
      expect(await open(old.id)).toBe(404);
      vi.stubEnv("APPROVALS_WAIT", "false");
      reset();

      // Answered elsewhere in the meantime: that answer stands.
      const elsewhere = await waiting();
      const elsewhereGrant = await open(elsewhere.id) as string;
      const elsewhereYes = await signed(elsewhereGrant, "APPROVED");
      expect((await request(`/approvals/${elsewhere.id}/decide`, "", { decision: "REJECTED" })).status).toBe(200);
      expect((await run((await approval(elsewhereGrant)).runId)).status).toBe("CANCELLED");
      expect(await decide(elsewhereGrant, elsewhereYes)).toBe(404);
      expect(await approval(elsewhere.id)).toMatchObject({ status: "REJECTED" });
      expect(await file(elsewhere.id)).toMatchObject({ channel: "unknown", signed: "not_signed", device: "none", session: "none", decision: "REJECTED" });
      expect((await run(elsewhere.runId)).status).toBe("CANCELLED");

      // Asked several times at the same moment: one waiting run, one grant, and asking again returns it.
      const crowd = await waiting();
      const before = await anchors();
      const answers = await Promise.all([1, 2, 3, 4].map(() => open(crowd.id)));
      const opened = new Set(answers.filter(a => typeof a === "string"));
      expect(opened.size).toBe(1);
      expect(await anchors()).toBe(before + 1);
      expect(await db.pairedApproval.count({ where: { tenantId, localTaskId: crowd.id } })).toBe(1);
      expect(await open(crowd.id)).toBe([...opened][0]);
      expect((await request(`/approvals/${crowd.id}/decide`, "", { decision: "REJECTED" })).status).toBe(200);
      expect(await anchors()).toBe(before);

      // The connection was edited after the review: the decision stands, the spend refuses it, the agent is told.
      const edited = await waiting();
      const editedGrant = await open(edited.id) as string;
      const editedYes = await signed(editedGrant, "APPROVED");
      await db.externalConnection.update({ where: { id: connId }, data: { label: "renamed" } });
      expect(await decide(editedGrant, editedYes)).toBe(200);
      expect(await approval(edited.id)).toMatchObject({ status: "APPROVED", consumedAt: null });
      expect(await told(edited.runId)).toEqual([expect.stringContaining("was not run")]);
      expect((await run(edited.runId)).status).toBe("RUNNING");
      expect(calls).toEqual([]);

      // The process dies between the signature and the rest: the sweeper continues the run, nothing is sent.
      // Stopped in that gap: it stays stopped, nothing is sent.
      const commitOnly = async (id: string, verdict: "APPROVED" | "REJECTED" = "APPROVED") => {
        const body = await signed(id, verdict);
        await runWithTenant(tenantId, () => transaction(async tx =>
          expect(await commitPairedDecision(tx, pair.phoneScope, id, verdict, body.envelope)).toBe(true)));
        const { runId, actionHash } = await approval(id);
        const [row] = await db.$queryRaw<{ review: string }[]>`SELECT review_json AS review FROM paired_approvals WHERE approval_id = ${id}`;
        const action = JSON.parse(row.review);
        expect(computeActionHash(action)).toBe(actionHash);
        return { action, runId };
      };
      reset();
      const died = await waiting();
      await commitOnly(await open(died.id) as string);
      expect((await mark(died.id))?.resume).toBe("open");
      // Not in the moment between the signature and the order.
      await runWithTenant(tenantId, () => sweepLostResumes({ tenantId }));
      expect((await run(died.runId)).status).toBe("WAITING_APPROVAL");
      expect(enqueue).not.toHaveBeenCalled();
      await runWithTenant(tenantId, () => sweepLostResumes({ tenantId, now: Date.now() + RESUME_GRACE_MS + 1000 }));
      expect((await run(died.runId)).status).toBe("RUNNING");
      expect(enqueue).toHaveBeenCalledTimes(1);

      // A rejection in the same gap: the sweeper cancels the run, also when a step beside it asked something since, but not a run that was continued.
      reset();
      const lostNo = await waiting();
      await commitOnly(await open(lostNo.id) as string, "REJECTED");
      const at = Date.now() + RESUME_GRACE_MS + 60_000; // a minute of room for a slow machine
      const sweepNo = (now?: number) => runWithTenant(tenantId, () => sweepLostRejections({ tenantId, now }));
      expect(await sweepNo()).toBe(0);
      expect((await run(lostNo.runId)).status).toBe("WAITING_APPROVAL");
      await runWithTenant(tenantId, () => sweepLostResumes({ tenantId, now: at }));
      expect((await run(lostNo.runId)).status).toBe("WAITING_APPROVAL");
      expect(await sweepNo(at)).toBe(1);
      expect((await run(lostNo.runId)).status).toBe("CANCELLED");
      expect(await sweepNo(at)).toBe(0);
      const beside = await waiting();
      await commitOnly(await open(beside.id) as string, "REJECTED");
      await db.approval.create({ data: { runId: beside.runId, type: "INPUT", status: "PENDING", description: "a step beside it", createdAt: new Date(Date.now() + 1000) } });
      expect(await sweepNo(at)).toBe(1);
      expect((await run(beside.runId)).status).toBe("CANCELLED");
      const movedOn = await waiting();
      await commitOnly(await open(movedOn.id) as string, "REJECTED");
      await db.run.update({ where: { id: movedOn.runId }, data: { startedAt: new Date(Date.now() + 1000) } }); // picked up again, now waiting at a later step
      expect(await sweepNo(at)).toBe(0);
      expect((await run(movedOn.runId)).status).toBe("WAITING_APPROVAL");
      expect(enqueue).not.toHaveBeenCalled();

      reset();
      const stopped = await waiting();
      const { action: stoppedAction, runId: stoppedAnchor } = await commitOnly(await open(stopped.id) as string);
      await db.run.update({ where: { id: stopped.runId }, data: { status: "CANCELLED", state: "CANCELLED", completedAt: new Date() } });
      await runWithTenant(tenantId, () => settlePhoneControl(account, stoppedAction, "APPROVED"));
      expect((await run(stopped.runId)).status).toBe("CANCELLED");
      expect(enqueue).not.toHaveBeenCalled();
      expect((await mark(stopped.id))?.resume).toBe("not_started");
      expect(await told(stopped.runId)).toEqual([expect.stringContaining("was not run")]);
      expect((await run(stoppedAnchor)).status).toBe("CANCELLED");
      expect(calls).toEqual([]);

      // APPROVALS_WAIT with RUN_BUDGET_SOURCE: the run gave its unused budget away while it waited and asks for it with the yes.
      reset();
      vi.stubEnv("APPROVALS_WAIT", "true");
      vi.stubEnv("RUN_BUDGET_SOURCE", "true");
      await db.run.updateMany({ where: { tenantId, status: { in: ["RUNNING", "WAITING_APPROVAL"] } }, data: { status: "CANCELLED", completedAt: new Date() } });
      await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "s", agentRole: "ops", order: 0 }], config: { monthlyBudgetUsd: 5 } } });
      await db.activityLog.create({ data: { tenantId, actor: userId, action: "pipeline.budget.update", resource: "pipeline", resourceId: pipelineId,
        details: { monthlyBudgetUsd: 5 } } });
      const waitingWith = async () => {
        const w = await waiting();
        await db.approval.update({ where: { id: w.id }, data: { expiresAt: null, openEnded: true } });
        await db.run.update({ where: { id: w.runId }, data: { budgetUsd: 4 } });
        return w;
      };
      const other = await db.run.create({ data: { pipelineId, tenantId, workspaceId: companyId, status: "RUNNING", budgetUsd: 4 } });
      const room = (free: boolean) => db.run.update({ where: { id: other.id }, data: free ? { status: "COMPLETED", completedAt: new Date() } : { status: "RUNNING", completedAt: null } });
      const poor = await waitingWith();
      const poorGrant = await open(poor.id) as string;
      const poorYes = await signed(poorGrant, "APPROVED");
      const noRoom = await request(`/approvals/${poorGrant}/paired/decide`, pair.handle, poorYes);
      expect(noRoom.status).toBe(409);
      expect(await noRoom.json()).toMatchObject({ code: "RUN_BUDGET_NO_ROOM" });
      for (const id of [poor.id, poorGrant]) expect(await approval(id)).toMatchObject({ status: "PENDING", decidedBy: null });
      expect(await mark(poor.id)).toBeUndefined();
      expect((await run(poor.runId)).status).toBe("WAITING_APPROVAL");
      expect(calls).toEqual([]);
      // Asked for in the chat: told the same, and the message stays open.
      link = await linkChat(); // unlinked further up
      const poorAsk = await ask(poorGrant, "APPROVED");
      const noRoomChat = await request("/telegram/decide", pair.handle, { ...poorYes, updateId: poorAsk });
      expect(noRoomChat.status).toBe(409);
      expect(await noRoomChat.json()).toMatchObject({ code: "RUN_BUDGET_NO_ROOM" });
      expect(await message(poorAsk)).toEqual({ consumedAt: null, outcome: null });
      for (const id of [poor.id, poorGrant]) expect(await approval(id)).toMatchObject({ status: "PENDING", decidedBy: null });
      // There is room: the same signature is taken.
      await room(true);
      expect(await chatDecide(poorAsk, poorYes)).toBe(200);
      expect(calls).toEqual([`${poor.targetId}/deactivate`]);
      expect((await run(poor.runId)).status).toBe("RUNNING");
      await db.run.update({ where: { id: poor.runId }, data: { status: "COMPLETED", completedAt: new Date() } });

      // Somebody deletes the pipeline in the same moment: holds the control and waits for the grant, which the open signature holds. The look
      // at the budget waits for the control on a connection of its own, so PostgreSQL sees no ring. It gives up soon, and one of the two goes on.
      reset();
      const met = await waitingWith();
      const metGrant = await open(met.id) as string;
      const metYes = await signed(metGrant, "APPROVED");
      const lock = (tx: Pick<typeof db, "$queryRaw">, id: string) => tx.$queryRaw`SELECT id FROM approvals WHERE id = ${id} FOR UPDATE`;
      const waits = async (tx: Pick<typeof db, "$queryRaw">) => (await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`)[0]!.n;
      const began = Date.now();
      let answered: Promise<number> | undefined;
      const deleting = await db.$transaction(async tx => {
        await lock(tx, met.id);
        answered = decide(metGrant, metYes);
        await vi.waitFor(async () => expect(await waits(tx)).toBe(1), { timeout: 10_000, interval: 20 });
        await lock(tx, metGrant);
      }, { timeout: 60_000 }).then(() => "done", () => "ended");
      const metStatus = await answered!;
      expect(Date.now() - began).toBeLessThan(15_000);
      expect(deleting).toBe(metStatus === 200 ? "ended" : "done");
      if (metStatus !== 200) {
        // Nothing of the signature was written, and it can be given again.
        for (const id of [met.id, metGrant]) expect(await approval(id)).toMatchObject({ status: "PENDING", decidedBy: null });
        expect(await decide(metGrant, metYes)).toBe(200);
      }
      expect(calls).toEqual([`${met.targetId}/deactivate`]);
      await db.run.update({ where: { id: met.runId }, data: { status: "COMPLETED", completedAt: new Date() } });

      // The room goes between the signature and the start: the control waits again, for the answer itself and for the sweeper.
      for (const how of ["settle", "sweep"]) {
        reset();
        const raced = await waitingWith();
        const { action } = await commitOnly(await open(raced.id) as string);
        await room(false);
        await runWithTenant(tenantId, async () => how === "settle" ? settlePhoneControl(account, action, "APPROVED")
          : void await sweepLostResumes({ tenantId, now: Date.now() + RESUME_GRACE_MS + 1000 }));
        expect(await approval(raced.id), how).toMatchObject({ status: "PENDING", decidedBy: null, decidedAt: null, expiresAt: null, consumedAt: null });
        expect((await mark(raced.id))?.resume).toBe("no_budget");
        expect((await run(raced.runId)).status).toBe("WAITING_APPROVAL");
        expect(calls).toEqual([]);
        await room(true);
        if (how === "settle") {
          const next = await open(raced.id) as string;
          expect(await decide(next, await signed(next, "APPROVED"))).toBe(200);
          expect(calls).toEqual([`${raced.targetId}/deactivate`]);
          expect(await file(raced.id)).toMatchObject({ ...byPhone, decision: "APPROVED" });
        } else {
          // Signed, waited again, then answered the ordinary way: the old signature does not count for the new answer.
          expect((await request(`/approvals/${raced.id}/decide`, "", { decision: "REJECTED" })).status).toBe(200);
          expect(await file(raced.id)).toMatchObject({ channel: "unknown", signed: "not_signed", decision: "REJECTED" });
        }
        await db.run.update({ where: { id: raced.runId }, data: { status: "COMPLETED", completedAt: new Date() } });
      }

      // A job of the same run comes to its end between the signature and the order: the run is not over before the order was sent.
      reset();
      const ending = await waitingWith();
      const { action: endingAction } = await commitOnly(await open(ending.id) as string);
      const { writeLifecycle } = await import("../../run/write-lifecycle");
      const end = () => runWithTenant(tenantId, () => writeLifecycle(ending.runId, tenantId, "COMPLETED", { completedAt: new Date() }, { onlyIfStatus: ["RUNNING", "WAITING_APPROVAL"] }));
      expect(await end()).toBe(false);
      expect((await run(ending.runId)).status).toBe("WAITING_APPROVAL");
      // An order that nobody sends any more (a day later) does not hold the run.
      const signedAt = (await db.approval.findUniqueOrThrow({ where: { id: ending.id } })).decidedAt!;
      const { status, state } = await db.run.findUniqueOrThrow({ where: { id: ending.runId } });
      await db.approval.update({ where: { id: ending.id }, data: { decidedAt: new Date(Date.now() - 25 * 60 * 60_000) } });
      expect(await end()).toBe(true);
      await db.approval.update({ where: { id: ending.id }, data: { decidedAt: signedAt } });
      await db.run.update({ where: { id: ending.runId }, data: { status, state, completedAt: null } });
      await runWithTenant(tenantId, () => settlePhoneControl(account, endingAction, "APPROVED"));
      expect(calls).toEqual([`${ending.targetId}/deactivate`]);
      expect(await end()).toBe(true);
    } finally {
      server.close();
      await db.approval.deleteMany({ where: { tenantId } });
      await dropTenants(db, [tenantId]);
      await Promise.all([pairing.$disconnect(), db.$disconnect(), prisma.$disconnect()]);
      redis.disconnect();
      vi.unstubAllEnvs();
    }
  },
  240000,
);
