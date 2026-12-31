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

bindEnvToTestDb();

// BRA-474 ONY-06 d. Real enrolment, the pairing role for issue and signature, the
// phone route for the decision and the runtime role for copy, claim and check.
it.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL)(
  "copies a signed phone verdict onto one scoped approval and sends it through the common check",
  async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    // Read once when the server starts; the Telegram part below needs it for its chat lookup.
    vi.stubEnv("RLS_BIND_SYSTEM_SCOPE", "true");
    for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
      "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"])
      vi.stubEnv(key, "true");
    const db = makeClient();
    const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL });
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "ony06-phone");
    const { redis } = await import("../../../lib/redis");
    const { prisma, tenantTx } = await import("../../../lib/db");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { errorHandler } = await import("../../../middleware/error");
    const { hashPassword } = await import("../../auth/password-hash");
    const auth = await import("../../auth/pairing-sessions");
    const { authRouter } = await import("../../auth/auth.router");
    const { pairingRouter } = await import("../../device-pairing/router");
    const { capturePairingHandle } = await import("../../device-pairing/handle");
    const { approvalRouter } = await import("../router");
    const { sitePermissionRouter } = await import("../site-permission-router");
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(capturePairingHandle);
    app.use(express.json());
    app.use("/auth", authRouter);
    app.use("/device-pairing/v1", pairingRouter(protocol, (action) => db.$transaction(action)));
    app.use("/approvals", approvalRouter);
    app.use("/runs", (await import("../../run/router")).runRouter);
    app.use("/site-permissions/v1", sitePermissionRouter());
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
      const request = (path: string, handle: string, body: unknown) =>
        fetch(base + path, {
          method: "POST",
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
        return { owner: owner.scope, ownerHandle: owner.secret, handle: phone.secret, sign, phone: { ...binding, challengeHash } };
      })();

      const { createRedisRegistryStore } = await import("../../relay/registry-store");
      const { pairedOutbox } = await import("../../../lib/paired-outbox");
      const { configurePairedApprovals } = await import("../paired-approval");
      const { buildApprovalStamp } = await import("../exact-action");
      const { checkPermission, claimPermission, currentPolicyRevision, observePermissionRole, permissionAction,
        revokePermission } = await import("../scoped-policy");
      const { listSitePermissions } = await import("../site-inventory");
      const { applyPhonePermission, phonePermissionTool, requestPhonePermission } = await import("../phone-permission");
      const transaction: AuthorityTransaction = (work) =>
        pairing.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          return work(tx);
        });
      configurePairedApprovals(pairedOutbox(transaction));
      const inApp: AuthorityTransaction = (work) => runWithTenant(tenantId, () => tenantTx(work));

      const relaySessionId = randomUUID();
      await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
        status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");
      const agentId = randomUUID();
      await db.agent.create({ data: { id: agentId, companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
      const data = { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId, trigger: "manual" };
      const { id: runId } = await db.run.create({ data: { ...data, status: "RUNNING", state: "RUNNING" } });
      const target = { ...account, companyId, agentId, runId, planVersion: 1 };
      const authority = { ...target, role: "ADMIN", toolName: "browser.read", origin: "https://example.org",
        authorizationRevision: await inApp(tx => observePermissionRole(tx, target)),
        policyRevision: await inApp(tx => currentPolicyRevision(tx, tenantId)),
        mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };

      const pending = async (duration: string, surface = "phone") => {
        const choice = { duration, surface, actionHash: "v1:" + "4".repeat(64), expiresAt: Date.now() + 600_000 };
        const { id } = await db.approval.create({ data: { ...buildApprovalStamp(permissionAction(authority, choice)), runId,
          type: "INPUT", status: "PENDING", description: "Synthetic" } });
        return { id, choice, input: { op: "allow-site", approvalId: id, authority, choice } };
      };
      type Pending = Awaited<ReturnType<typeof pending>>;
      const ask = async (p: Pending, over: Record<string, unknown> = {}) => {
        const phoneRun = randomUUID();
        await db.run.create({ data: { ...data, id: phoneRun, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
          deadline: new Date(Date.now() + 120_000) } });
        return runWithTenant(tenantId, () => requestPhonePermission(transaction, { owner: pair.owner, approvalId: p.id,
          authority, choice: p.choice, phone: pair.phone, attest: async () => ({ runId: phoneRun, companyId, pipelineId,
            surface: "desktop" as const, relaySessionId, localActionId: randomUUID() }), ...over }));
      };
      const review = async (id: string) => {
        const response = await request(`/approvals/${id}/paired/review`, pair.handle, {});
        expect(response.status).toBe(200);
        return await response.json() as { fields: Record<string, unknown>; action: unknown };
      };
      const signedChoice = async (id: string, decision: string) => {
        const { fields } = await review(id);
        const payload = { ...fields, decision };
        const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload,
          signature: await pair.sign(signedApproval.signingInput(payload)!) };
        return { confirmed: true, decision, envelope };
      };
      const decide = async (id: string, decision: string) =>
        (await request(`/approvals/${id}/paired/decide`, pair.handle, await signedChoice(id, decision))).status;
      const claim = (p: Pending) => inApp(tx => claimPermission(tx, authority, p.choice, p.id));
      const works = (p: Pending) => inApp(tx => checkPermission(tx, authority, p.id));
      const read = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });

      // Refused before anything is sent.
      const task = await pending("task");
      vi.stubEnv("PAIRED_PHONE_DECISIONS", "false");
      expect(await ask(task)).toBeNull();
      vi.stubEnv("PAIRED_PHONE_DECISIONS", "true");
      expect(await ask(task, { phone: { ...pair.phone, deviceId: randomUUID() } })).toBeNull();
      expect(await ask(task, { owner: { ...pair.owner, userId: randomUUID() } })).toBeNull();
      expect(await ask(task, { authority: { ...authority, origin: "https://other.example" } })).toBeNull();
      expect(await ask(task, { authority: { ...authority, baseline: "deny" } })).toBeNull();
      expect(await ask(task, { choice: { ...task.choice, duration: "always" } })).toBeNull();
      expect(await ask(await pending("task", "desktop"))).toBeNull();
      expect(await db.pairedApproval.count({ where: { tenantId } })).toBe(0);

      // One question to the one phone; it shows the whole permission.
      const grant = (await ask(task))!;
      expect(grant).toMatch(/^p16_/);
      expect(await ask(task)).toBeNull();
      expect((await review(grant)).action).toEqual({ toolName: phonePermissionTool, amountUsd: null, input: task.input });
      // Undecided: nothing to copy, nothing to claim.
      expect(await inApp(tx => applyPhonePermission(tx, grant, task.input))).toBeNull();
      expect(await claim(task)).toBe(false);

      // The route copies the signed decision: channel phone, the verified device, the phone's own time.
      expect(await decide(grant, "APPROVED")).toBe(200);
      const signed = await read(grant);
      expect(signed).toMatchObject({ status: "APPROVED", decidedChannel: "phone", decidedClientId: pair.phone.deviceId });
      expect(await read(task.id)).toMatchObject({ status: "APPROVED", decidedBy: userId, decidedAt: signed.decidedAt,
        decidedChannel: "phone", decidedClientId: pair.phone.deviceId, consumedAt: null });
      expect(await db.activityLog.count({ where: { tenantId, action: "approval.approved", resourceId: task.id } })).toBe(1);
      expect(await inApp(tx => applyPhonePermission(tx, grant, task.input))).toBeNull();

      // The common claim, check and list.
      expect(await claim(task)).toBe(true);
      expect(await works(task)).toBe(true);
      expect(await db.scopedPermission.findUniqueOrThrow({ where: { decisionId: task.id } }))
        .toMatchObject({ surface: "phone", decidedChannel: "phone", clientId: pair.phone.deviceId });
      expect((await inApp(tx => listSitePermissions(tx, account))).entries).toEqual([
        expect.objectContaining({ decisionId: task.id, surface: "phone", verified: true, origin: "https://example.org" })]);

      // A copy lost after the commit can be repeated, but only for the approval and permission that were signed.
      const single = await pending("once");
      const other = await pending("once");
      const lost = (await ask(single))!;
      vi.stubEnv("EXECUTOR_CONTRACT", "false"); // closes the copy, not the signature
      expect(await decide(lost, "APPROVED")).toBe(200);
      vi.stubEnv("EXECUTOR_CONTRACT", "true");
      expect(await read(single.id)).toMatchObject({ status: "PENDING", decidedChannel: null });
      for (const input of [other.input, { ...single.input, approvalId: other.id },
        { ...single.input, choice: { ...single.choice, duration: "task" } },
        { ...single.input, authority: { ...authority, origin: "https://other.example" } }, { ...single.input, extra: true }]) {
        expect(await inApp(tx => applyPhonePermission(tx, lost, input))).toBeNull();
      }
      expect(await inApp(tx => applyPhonePermission(tx, other.id, single.input))).toBeNull();
      const copies = await Promise.all([1, 2].map(() => inApp(tx => applyPhonePermission(tx, lost, single.input))));
      expect(copies.filter(Boolean)).toEqual(["APPROVED"]);
      expect(await read(other.id)).toMatchObject({ status: "PENDING" });
      expect([await claim(single), await claim(single)]).toEqual([true, false]);

      // A refusal on the phone closes the approval as well.
      const refused = await pending("task");
      expect(await decide((await ask(refused))!, "REJECTED")).toBe(200);
      expect(await read(refused.id)).toMatchObject({ status: "REJECTED", decidedChannel: "phone" });
      expect(await claim(refused)).toBe(false);

      // Revoke: ends the phone's saved permission, and one signed before it but copied and claimed later.
      const late = await pending("task");
      const lateGrant = (await ask(late))!;
      vi.stubEnv("EXECUTOR_CONTRACT", "false");
      expect(await decide(lateGrant, "APPROVED")).toBe(200);
      vi.stubEnv("EXECUTOR_CONTRACT", "true");
      expect(await inApp(tx => revokePermission(tx, account, task.id))).toBe(true);
      expect(await works(task)).toBe(false);
      expect(await inApp(tx => applyPhonePermission(tx, lateGrant, late.input))).toBe("APPROVED");
      expect(await claim(late)).toBe(false);
      // Asked and signed again after the revoke, it works.
      const again = await pending("task");
      expect(await decide((await ask(again))!, "APPROVED")).toBe(200);
      expect(await claim(again)).toBe(true);
      expect(await works(again)).toBe(true);

      // ---- The whole path over the routes, every switch on.
      const sp = async (path: string, body: unknown, handle = "") => {
        const response = await request("/site-permissions/v1" + path, handle, body);
        return { status: response.status, body: await response.json() as Record<string, any> };
      };
      const context = { companyId, agentId, runId, planVersion: 1 };
      const origin = "https://example.org";
      const phoneTarget = { relaySessionId, host: "desktop", ...pair.phone };
      const onPhone = { context, origin, duration: "task", surface: "phone", phone: phoneTarget };
      // Without the pairing executor of the server nothing is asked.
      expect((await sp("/request", onPhone, pair.ownerHandle)).body).toEqual({ asked: null });
      const { configureCredentialExecutor } = await import("../../../lib/device-credential-store");
      configureCredentialExecutor(transaction);
      const onDesktop = { context, origin, duration: "always", surface: "desktop" };
      const runState = () => db.run.findUniqueOrThrow({ where: { id: runId }, select: { status: true, state: true } });
      const running = { status: "RUNNING", state: "RUNNING" };
      const answered = async (id: string) => (await sp("/claim", { decisionId: id })).body.status;

      // Refused: no pairing handle, "always" on the phone, a phone nobody enrolled. Nothing stays open.
      expect((await sp("/request", onPhone)).body).toEqual({ asked: null });
      expect((await sp("/request", { ...onPhone, duration: "always" }, pair.ownerHandle)).status).toBe(400);
      expect((await sp("/request", { ...onPhone, authority: {} }, pair.ownerHandle)).status).toBe(400);
      expect((await sp("/request", { ...onPhone, phone: { ...phoneTarget, deviceId: randomUUID() } }, pair.ownerHandle)).body)
        .toEqual({ asked: null });
      expect(await db.approval.count({ where: { tenantId, runId, status: "PENDING", metadata: { path: ["scopedPermissionQuestion"], not: "x" } } })).toBe(0);
      expect(await db.run.count({ where: { tenantId, id: { startsWith: "pex_" }, status: "WAITING_APPROVAL" } })).toBe(0);

      // Ask on the computer, answer on the phone, claim once, use, revoke.
      const { asked } = (await sp("/request", onPhone, pair.ownerHandle)).body;
      expect(asked).toEqual({ decisionId: expect.any(String), actionHash: expect.stringMatching(/^v1:/),
        expiresAt: expect.any(Number), phoneApprovalId: expect.stringMatching(/^p16_/) });
      // The team's activity list never shows which site was asked for.
      expect(await db.activityLog.findMany({ where: { tenantId, action: "site_permission.request" }, select: { resource: true }, distinct: ["resource"] }))
        .toEqual([{ resource: "scoped_permission" }]);
      expect(await answered(asked.decisionId)).toBe("pending");
      expect((await review(asked.phoneApprovalId)).action).toMatchObject({ toolName: phonePermissionTool,
        input: { authority: { origin, companyId, agentId, runId, userId }, choice: { duration: "task", surface: "phone" } } });
      expect(await decide(asked.phoneApprovalId, "APPROVED")).toBe(200);
      expect((await runState())).toEqual(running);
      expect((await db.run.findFirstOrThrow({ where: { approvals: { some: { id: asked.phoneApprovalId } } } })).status).toBe("CANCELLED");
      expect([await answered(asked.decisionId), await answered(asked.decisionId)]).toEqual(["claimed", "used"]);
      const listed = (await sp("/list", { context })).body;
      const entry = listed.entries.find((e: { decisionId: string }) => e.decisionId === asked.decisionId);
      expect(entry).toMatchObject({ surface: "phone", duration: "task", verified: true, origin });
      const { actionHash: _hash, ...stored } = entry.check;
      const check = { decisionId: asked.decisionId, authority: { ...context, toolName: "browser.read", origin, ...stored } };
      expect((await sp("/check", check)).body.allowed).toBe(true);
      expect((await sp("/revoke", { decisionId: asked.decisionId })).body.revoked).toBe(true);
      expect((await sp("/check", check)).body.allowed).toBe(false);
      expect((await sp("/list", {})).body.entries).toEqual([]);

      // The copy was lost after the signature: the claim repeats it.
      const lostAsk = (await sp("/request", { ...onPhone, duration: "once" }, pair.ownerHandle)).body.asked;
      vi.stubEnv("EXECUTOR_CONTRACT", "false");
      expect(await decide(lostAsk.phoneApprovalId, "APPROVED")).toBe(200);
      vi.stubEnv("EXECUTOR_CONTRACT", "true");
      expect(await read(lostAsk.decisionId)).toMatchObject({ status: "PENDING" });
      expect([await answered(lostAsk.decisionId), await answered(lostAsk.decisionId)]).toEqual(["claimed", "used"]);

      // ---- ENT-05: the same question decided from Telegram, through its routes with its switch on.
      // The chat only asks; the enrolled phone key signs. Synthetic updates, no bot.
      const webhookValue = randomUUID();
      for (const [key, value] of [["TELEGRAM_CHANNEL", "true"], ["TELEGRAM_BOT_ID", "7005"],
        ["TELEGRAM_WEBHOOK_SECRET", webhookValue]]) vi.stubEnv(key, value);
      app.use("/telegram/v1", (await import("../../telegram/router")).telegramRouter());
      const { telegramReply } = await import("../../telegram/replies");
      const chatId = 1 + Number.parseInt(randomUUID().slice(0, 8), 16);
      let updateId = 1 + Number.parseInt(randomUUID().slice(0, 7), 16);
      const say = async (text: string) => {
        const response = await fetch(base + "/telegram/v1/webhook", { method: "POST",
          headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": webhookValue },
          body: JSON.stringify({ update_id: ++updateId, message: { date: Math.floor(Date.now() / 1000), text,
            chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false } } }) });
        expect(response.status).toBe(200);
        const answer = await response.text();
        return answer === "OK" ? null : (JSON.parse(answer) as { text: string }).text;
      };
      const tg = async (path: string, body: unknown) => {
        const response = await request("/telegram/v1" + path, pair.handle, body);
        return { status: response.status, body: await response.json() as Record<string, any> };
      };
      const outcomes = async () => (await db.telegramUpdate.findMany({ where: { tenantId }, orderBy: { receivedAt: "asc" } })).map(u => u.outcome);
      const askedOnPhone = async () => {
        const question = (await sp("/request", { ...onPhone, duration: "once" }, pair.ownerHandle)).body.asked;
        // Telegram dates its messages in whole seconds.
        const second = Math.floor(Date.now() / 1000);
        await expect.poll(() => Math.floor(Date.now() / 1000), { timeout: 3_000 }).toBeGreaterThan(second);
        return question as { decisionId: string; phoneApprovalId: string };
      };
      expect((await tg("/link", {})).status).toBe(409); // not the owner of a company
      await db.companyMember.updateMany({ where: { tenantId, companyId, userId }, data: { role: "OWNER" } });
      expect(await say(`/start ${(await tg("/link", {})).body.code}`)).toBe(telegramReply("linked", "en"));

      const chatAsk = await askedOnPhone();
      expect(await say(`/status ${chatAsk.phoneApprovalId}`)).toBe(telegramReply("statusPending", "en"));
      expect(await say(`/status p16_${randomUUID()}`)).toBe(telegramReply("statusNone", "en"));
      expect(await say(`/approve ${chatAsk.phoneApprovalId}`)).toBe(telegramReply("decisionReceived", "en"));
      expect(await read(chatAsk.phoneApprovalId)).toMatchObject({ status: "PENDING" });
      const wanted = async () => (await tg("/pending", {})).body.decisions as { updateId: string }[];
      expect(await wanted()).toMatchObject([{ updateId: String(updateId), approvalId: chatAsk.phoneApprovalId, decision: "APPROVED" }]);
      // The other decision, and a body without a signature, leave the request where it is.
      const sign = async (id: string, decision: string) => ({ updateId: String(updateId), ...await signedChoice(id, decision) });
      expect((await tg("/decide", await sign(chatAsk.phoneApprovalId, "REJECTED"))).status).toBe(404);
      expect((await tg("/decide", { updateId: String(updateId), confirmed: true, decision: "APPROVED" })).status).toBe(404);
      expect(await outcomes()).toEqual(["status_pending", "status_none", null]);
      // A signature that does not hold spends the request and decides nothing.
      const forgedSign = await sign(chatAsk.phoneApprovalId, "APPROVED");
      forgedSign.envelope.signature = await pair.sign("something else");
      expect((await tg("/decide", forgedSign)).status).toBe(404);
      expect((await outcomes()).at(-1)).toBe("refused");
      expect(await wanted()).toEqual([]);
      expect(await read(chatAsk.phoneApprovalId)).toMatchObject({ status: "PENDING" });
      // Asked again and signed: decided once, as from the phone, and the site permission follows.
      expect(await say(`/approve ${chatAsk.phoneApprovalId}`)).toBe(telegramReply("decisionReceived", "en"));
      const yes = await sign(chatAsk.phoneApprovalId, "APPROVED");
      expect(await tg("/decide", yes)).toEqual({ status: 200, body: { success: true, approvalId: chatAsk.phoneApprovalId,
        actionHash: expect.stringMatching(/^v1:/), decision: "APPROVED" } });
      expect((await tg("/decide", yes)).status).toBe(404);
      expect(await read(chatAsk.phoneApprovalId)).toMatchObject({ status: "APPROVED", decidedChannel: "phone", decidedClientId: pair.phone.deviceId });
      expect([await answered(chatAsk.decisionId), await answered(chatAsk.decisionId)]).toEqual(["claimed", "used"]);
      const chatNo = await askedOnPhone();
      expect(await say(`/reject ${chatNo.phoneApprovalId}`)).toBe(telegramReply("decisionReceived", "en"));
      expect((await tg("/decide", await sign(chatNo.phoneApprovalId, "REJECTED"))).status).toBe(200);
      expect(await answered(chatNo.decisionId)).toBe("refused");
      expect(await outcomes()).toEqual(["status_pending", "status_none", "refused", "approved", "rejected"]);
      await db.companyMember.updateMany({ where: { tenantId, companyId, userId }, data: { role: "MEMBER" } });

      // On the computer: only with the proof of an enrolled key, and the run goes on untouched.
      const { decisionClientStatement } = await import("../decision-client");
      const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const computerId = randomUUID();
      await db.executorCredential.create({ data: { computerId, tenantId, userId, keyId: "k1",
        publicKey: Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex") } });
      const onComputer = async (question: { decisionId: string; actionHash: string }, decision: "APPROVED" | "REJECTED",
        channel: "desktop" | "cli" | null) => {
        const proof = channel && { channel, computerId, keyId: "k1", issuedAtMs: Date.now() };
        const client = proof && { ...proof, signature: Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
          key.privateKey, new TextEncoder().encode(decisionClientStatement(account, { id: question.decisionId,
            actionHash: question.actionHash }, decision, proof)))).toString("base64url") };
        return (await request(`/approvals/${question.decisionId}/decide`, "", { decision, ...(client ? { client } : {}) })).status;
      };
      const local = (await sp("/request", onDesktop)).body.asked;
      expect(local.phoneApprovalId).toBeUndefined();
      expect(await onComputer(local, "APPROVED", null)).toBe(409);
      expect(await onComputer(local, "APPROVED", "cli")).toBe(409);
      expect(await onComputer(local, "APPROVED", "desktop")).toBe(200);
      expect(await runState()).toEqual(running);
      expect(await answered(local.decisionId)).toBe("claimed");
      expect((await sp("/list", {})).body.entries).toEqual([expect.objectContaining({ duration: "always", surface: "desktop" })]);
      const no = (await sp("/request", onDesktop)).body.asked;
      expect(await onComputer(no, "REJECTED", null)).toBe(200);
      expect(await answered(no.decisionId)).toBe("refused");
      expect(await runState()).toEqual(running);

      // Another person of the tenant cannot take the answer.
      const { claimSitePermission } = await import("../site-permission-request");
      const theirs = (await sp("/request", onDesktop)).body.asked;
      expect(await onComputer(theirs, "APPROVED", "desktop")).toBe(200);
      expect(await runWithTenant(tenantId, () => claimSitePermission({ tenantId, userId: randomUUID() }, theirs.decisionId))).toEqual({ status: "refused" });

      // An unanswered question lapses without touching the run, also while the run waits for something else.
      const { runApprovalExpiry } = await import("../expiry-cron");
      const late2 = (await sp("/request", onDesktop)).body.asked;
      await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
      await db.approval.update({ where: { id: late2.decisionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await runApprovalExpiry([tenantId]);
      expect(await read(late2.decisionId)).toMatchObject({ status: "REJECTED", decidedBy: null });
      expect((await runState()).status).toBe("WAITING_APPROVAL");
      expect(await answered(late2.decisionId)).toBe("refused");
      // Signed, but never copied and nobody claims: the run the phone's copy waits on is closed with the question.
      await db.run.update({ where: { id: runId }, data: running as never });
      const anchorOf = async (id: string) => (await db.run.findFirstOrThrow({ where: { approvals: { some: { id } } } })).status;
      const left = (await sp("/request", onPhone, pair.ownerHandle)).body.asked;
      vi.stubEnv("EXECUTOR_CONTRACT", "false");
      expect(await decide(left.phoneApprovalId, "APPROVED")).toBe(200);
      vi.stubEnv("EXECUTOR_CONTRACT", "true");
      // As after a server that stopped between the signature and the copy.
      await db.run.updateMany({ where: { tenantId, approvals: { some: { id: left.phoneApprovalId } } },
        data: { status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", completedAt: null } });
      await db.approval.update({ where: { id: left.decisionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await runApprovalExpiry([tenantId]);
      expect(await read(left.decisionId)).toMatchObject({ status: "REJECTED" });
      // The sweep spans all tenants: one of another test file may have taken the question and close its run a moment later.
      await expect.poll(() => anchorOf(left.phoneApprovalId), { timeout: 10_000 }).toBe("CANCELLED");
      // An open question does not hold a run whose own gate is approved; another open gate does.
      const { hasOpenApproval } = await import("../exact-action");
      const { driveApprovedRun } = await import("../router");
      await db.approval.updateMany({ where: { tenantId, runId, status: "PENDING" }, data: { status: "REJECTED" } }); // left by the first part
      await db.run.update({ where: { id: runId }, data: running as never });
      const open = (await sp("/request", onDesktop)).body.asked;
      await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
      const gate = await db.approval.create({ data: { runId, tenantId, type: "SPEND", description: "Synthetic", status: "PENDING" } });
      const second = await db.approval.create({ data: { runId, tenantId, type: "SPEND", description: "Synthetic", status: "PENDING" } });
      const drive = () => inApp(tx => driveApprovedRun(tx as never, gate.id, runId, tenantId));
      expect(await drive()).toMatchObject({ enqueue: false });
      expect(await inApp(tx => hasOpenApproval(tx, runId))).toBe(true);
      await db.approval.updateMany({ where: { id: { in: [gate.id, second.id] } }, data: { status: "APPROVED", decidedAt: new Date() } });
      expect(await inApp(tx => hasOpenApproval(tx, runId))).toBe(false);
      // Answered while the run waits: the answer is kept until the run goes on.
      expect(await onComputer(open, "APPROVED", "desktop")).toBe(200);
      expect((await runState()).status).toBe("WAITING_APPROVAL");
      expect(await answered(open.decisionId)).toBe("pending");
      expect(await drive()).toMatchObject({ enqueue: true });
      expect((await runState()).status).toBe("RUNNING");
      await db.run.update({ where: { id: runId }, data: running as never });
      expect(await answered(open.decisionId)).toBe("claimed");

      // Neither a question an agent asked nor the answer of a person becomes a site question.
      const forged = { scopedPermissionQuestion: { authority, choice: {} } };
      const plain = await db.approval.create({ data: { runId, tenantId, type: "INPUT", description: "Synthetic", status: "PENDING",
        metadata: { toolName: "ask_user", question: JSON.stringify(forged) } } });
      expect(await inApp(tx => hasOpenApproval(tx, runId))).toBe(true);
      expect((await request(`/approvals/${plain.id}/decide`, "", { decision: "REJECTED", note: JSON.stringify(forged), metadata: forged,
        ...forged })).status).toBe(200);
      expect(Object.keys((await db.approval.findUniqueOrThrow({ where: { id: plain.id } })).metadata as object).sort())
        .toEqual(["note", "question", "toolName"]);
      await db.run.update({ where: { id: runId }, data: { ...running, completedAt: null } as never });

      // A new question replaces the open one, also the copy on the phone, and closes the run that one waited on.
      const old = (await sp("/request", onPhone, pair.ownerHandle)).body.asked;
      expect(await anchorOf(old.phoneApprovalId)).toBe("WAITING_APPROVAL");
      const newer = (await sp("/request", onPhone, pair.ownerHandle)).body.asked;
      expect(await answered(old.decisionId)).toBe("refused");
      expect(await anchorOf(old.phoneApprovalId)).toBe("CANCELLED");
      // Refused on the web: the phone is not waited for any more.
      expect(await onComputer(newer, "REJECTED", null)).toBe(200);
      expect(await anchorOf(newer.phoneApprovalId)).toBe("CANCELLED");
      // ONY-06 e: every question closed without an answer leaves its row (rule 9), once and without the site.
      const closedRow = (id: string) => db.activityLog.findMany({ where: { tenantId, action: "site_permission.closed", resourceId: id },
        select: { actor: true, resource: true, details: true } });
      expect(await closedRow(old.decisionId)).toEqual([{ actor: userId, resource: "scoped_permission", details: { runId, closedBy: "system:replaced" } }]);
      expect(await closedRow(newer.decisionId)).toEqual([]);
      const closedBefore = await db.approval.findMany({ where: { tenantId, runId }, select: { id: true } });
      expect((await sp("/request", { ...onPhone, phone: { ...phoneTarget, deviceId: randomUUID() } }, pair.ownerHandle)).body).toEqual({ asked: null });
      const unsent = await db.approval.findFirstOrThrow({ where: { tenantId, runId, id: { notIn: closedBefore.map(r => r.id) } } });
      expect(unsent).toMatchObject({ status: "REJECTED", metadata: { closedBy: "system:not-sent" } });
      expect(await closedRow(unsent.id)).toEqual([{ actor: "system", resource: "scoped_permission", details: { runId, closedBy: "system:not-sent" } }]);
      const closers = async (id: string) => (await db.activityLog.findMany({ where: { tenantId, resourceId: id,
        action: { notIn: ["site_permission.request"] } }, select: { action: true } })).map(row => row.action);
      expect(await closers(late2.decisionId)).toEqual(["approval.expired"]);
      expect(await closers(newer.decisionId)).toEqual(["approval.rejected"]);
      // It stays a site question for every reader of the run's gates, and is never offered or claimed.
      expect((await import("../open-gate")).isPermissionQuestion(unsent)).toBe(true);
      expect(await answered(unsent.id)).toBe("refused");
      // The run is stopped: the phone's copy ends with the question.
      const { id: stopRun } = await db.run.create({ data: { ...data, status: "RUNNING", state: "RUNNING" } });
      const stopped = (await sp("/request", { ...onPhone, context: { ...context, runId: stopRun } }, pair.ownerHandle)).body.asked;
      expect(await anchorOf(stopped.phoneApprovalId)).toBe("WAITING_APPROVAL");
      expect((await request(`/runs/${stopRun}/stop`, "", {})).status).toBe(200);
      expect(await read(stopped.decisionId)).toMatchObject({ status: "REJECTED" });
      expect(await closers(stopped.decisionId)).toEqual(["approval.closed_by_stop"]);
      expect(await anchorOf(stopped.phoneApprovalId)).toBe("CANCELLED");
      // The computer went away: at its deadline the anchor no longer holds the pipeline; one still open does.
      const { closeLapsedAnchors } = await import("../../run/anchor-run");
      const gone = (await sp("/request", onPhone, pair.ownerHandle)).body.asked;
      const goneRun = (await read(gone.phoneApprovalId)).runId;
      const lapse = (scope = { tenantId, pipelineId }) => inApp(tx => closeLapsedAnchors(tx, scope));
      await lapse();
      expect(await anchorOf(gone.phoneApprovalId)).toBe("WAITING_APPROVAL");
      const own = await db.run.create({ data: { ...data, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", deadline: new Date(Date.now() - 1000) } });
      await db.run.update({ where: { id: goneRun }, data: { deadline: new Date(Date.now() - 1000) } });
      await lapse({ tenantId, pipelineId: randomUUID() });
      await lapse({ tenantId: randomUUID(), pipelineId });
      expect(await anchorOf(gone.phoneApprovalId)).toBe("WAITING_APPROVAL");
      await lapse();
      expect(await anchorOf(gone.phoneApprovalId)).toBe("CANCELLED");
      expect((await db.run.findUniqueOrThrow({ where: { id: own.id } })).status).toBe("WAITING_APPROVAL"); // a run of the user is not touched
      // Asked several times at once: one question stays open, and at most one phone copy still waits.
      const openNow = () => db.approval.count({ where: { tenantId, runId, type: "INPUT", status: "PENDING" } });
      const waiting = () => db.run.count({ where: { tenantId, id: { startsWith: "pex_" }, status: "WAITING_APPROVAL" } });
      const waitingBefore = await waiting();
      await Promise.all([1, 2, 3].map(() => sp("/request", onDesktop)));
      expect(await openNow()).toBe(1);
      const together = await Promise.all([1, 2, 3].map(() => sp("/request", onPhone, pair.ownerHandle)));
      expect(together.map(r => r.status)).toEqual([200, 200, 200]);
      expect(await openNow()).toBeLessThanOrEqual(1);
      expect(await waiting() - waitingBefore).toBe(await openNow());
      // A stop at the same moment as a new question: neither fails.
      const stop = () => inApp(async tx => {
        await tx.approval.updateMany({ where: { tenantId, runId, status: "PENDING" }, data: { status: "REJECTED" } });
        await tx.run.updateMany({ where: { id: runId, tenantId }, data: { status: "RUNNING" } });
      });
      for (let i = 0; i < 5; i++) {
        const [, again2] = await Promise.all([stop(), sp("/request", onDesktop)]);
        expect(again2.status).toBe(200);
      }
      // A site the phone would not show is not asked there.
      expect((await sp("/request", { ...onPhone, origin: "https://my_app.example.com" }, pair.ownerHandle)).body).toEqual({ asked: null });

      // ---- OTO-02: a question that waits (APPROVALS_WAIT). Switch OFF: neither route is there, and nothing above had a new field.
      const open1 = async (id: string) => (await sp("/open", { decisionId: id })).body.opened;
      const claimOf = async (id: string) => (await sp("/claim", { decisionId: id })).body;
      const days = (id: string) => db.approval.update({ where: { id }, data: { createdAt: new Date(Date.now() - 5 * 86_400_000), expiresAt: new Date(Date.now() - 4 * 86_400_000) } });
      const setRun = (over: Record<string, unknown>) => db.run.update({ where: { id: runId }, data: { ...running, completedAt: null, ...over } as never });
      const { runWithoutTenant } = await import("../../../lib/tenant-context");
      const sweep = async () => { const { sweepWaitingCards } = await import("../gone-sweep"); return runWithoutTenant("test", () => sweepWaitingCards([tenantId])); };
      await db.approval.updateMany({ where: { tenantId, runId, status: "PENDING" }, data: { status: "REJECTED" } });
      await setRun({});
      const before = (await sp("/request", onDesktop)).body.asked;
      for (const path of ["/open", "/withdraw"]) expect((await sp(path, { decisionId: before.decisionId })).status).toBe(404);
      expect(before.waits).toBeUndefined();
      expect((await request(`/approvals/${before.decisionId}/paired/site`, pair.handle, {})).status).toBe(404);
      vi.stubEnv("APPROVALS_WAIT", "true");

      // Asked on the computer, answered days later: the old hash is worth nothing, the one of this opening is.
      const wait1 = (await sp("/request", onDesktop)).body.asked;
      expect(wait1).toMatchObject({ waits: true, shown: expect.stringMatching(/^[0-9a-f]{64}$/) });
      await days(wait1.decisionId);
      await runApprovalExpiry([tenantId]);
      expect(await read(wait1.decisionId)).toMatchObject({ status: "PENDING", openEnded: true });
      expect(await claimOf(wait1.decisionId)).toEqual({ status: "pending" });
      expect(await onComputer(wait1, "APPROVED", "desktop")).toBe(409);
      const opened1 = await open1(wait1.decisionId);
      expect(opened1).toMatchObject({ state: "open", origin, duration: "always", shown: wait1.shown });
      expect(opened1.expiresAt).toBeGreaterThan(Date.now() + 500_000);
      expect(opened1.actionHash).not.toBe(wait1.actionHash);
      expect(await onComputer(wait1, "APPROVED", "desktop")).toBe(409);
      expect(await read(wait1.decisionId)).toMatchObject({ status: "PENDING" });
      expect(await onComputer({ ...wait1, ...opened1 }, "APPROVED", "desktop")).toBe(200);
      const taken1 = await claimOf(wait1.decisionId);
      expect(taken1).toMatchObject({ status: "claimed", granted: { actionHash: opened1.actionHash, expiresAt: opened1.expiresAt,
        principal: { tenantId, userId, companyId, agentId, runId, planVersion: 1 } } });
      expect(await claimOf(wait1.decisionId)).toEqual({ status: "used" });
      expect(await open1(wait1.decisionId)).toBeNull();
      // The permission counts from the answer, not from the question.
      const lasts = await db.scopedPermission.findUniqueOrThrow({ where: { decisionId: wait1.decisionId } });
      expect(lasts.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

      // The agent was changed while it waited: the opening says so with another value. The run waits: later. Another person: nothing.
      const wait2 = (await sp("/request", onDesktop)).body.asked;
      await db.agent.update({ where: { id: agentId }, data: { systemPrompt: "Read and write" } });
      const changed2 = await open1(wait2.decisionId);
      expect(changed2.state).toBe("open");
      expect(changed2.shown).not.toBe(wait2.shown);
      // Two openings at once: one hash is left, and only that one counts.
      const both = await Promise.all([open1(wait2.decisionId), open1(wait2.decisionId)]);
      const kept2 = (await read(wait2.decisionId)).actionHash;
      expect(both.filter((o: { actionHash: string }) => o.actionHash === kept2)).toHaveLength(1);
      await setRun({ status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" });
      expect(await open1(wait2.decisionId)).toEqual({ state: "later" });
      expect(await claimOf(wait2.decisionId)).toEqual({ status: "pending" });
      await setRun({});
      const { openSiteQuestion, withdrawSiteQuestion } = await import("../site-question-open");
      for (const actor of [{ tenantId, userId: randomUUID() }, { tenantId: randomUUID(), userId }]) {
        expect(await runWithTenant(actor.tenantId, () => openSiteQuestion(actor, wait2.decisionId))).toBeNull();
        expect(await runWithTenant(actor.tenantId, () => withdrawSiteQuestion(actor, wait2.decisionId))).toBe(false);
      }
      expect((await request(`/approvals/${wait2.decisionId}/paired/site`, pair.handle, {})).status).toBe(404); // asked on the computer
      // A no counts at any age; it is not "over".
      await days(wait2.decisionId);
      expect(await onComputer(wait2, "REJECTED", null)).toBe(200);
      expect(await claimOf(wait2.decisionId)).toEqual({ status: "refused" });

      // Taken back by the computer; and the end of the run takes the question along, for the claim, the opening and the hourly look.
      const closedBy = async (id: string) => ((await read(id)).metadata as { closedBy?: string }).closedBy;
      const back = (await sp("/request", onDesktop)).body.asked;
      expect((await sp("/withdraw", { decisionId: back.decisionId })).body).toEqual({ withdrawn: true });
      expect((await sp("/withdraw", { decisionId: back.decisionId })).body).toEqual({ withdrawn: false });
      expect([(await read(back.decisionId)).status, await closedBy(back.decisionId)]).toEqual(["REJECTED", "system:withdrawn"]);
      expect(await closers(back.decisionId)).toEqual(["site_permission.closed"]);
      for (const look of ["claim", "open", "sweep"]) {
        await setRun({});
        const ends = (await sp("/request", onDesktop)).body.asked;
        await sweep();
        expect((await read(ends.decisionId)).status).toBe("PENDING");
        await setRun({ status: "COMPLETED", state: null, completedAt: new Date() });
        if (look === "open") expect(await open1(ends.decisionId)).toEqual({ state: "over" });
        if (look === "sweep") await sweep();
        expect(await claimOf(ends.decisionId)).toEqual({ status: "refused", over: true });
        expect([(await read(ends.decisionId)).status, await closedBy(ends.decisionId)]).toEqual(["REJECTED", "system:gone"]);
        expect(await closers(ends.decisionId)).toEqual(["site_permission.closed"]);
      }
      await setRun({});
      // The run goes on, but the computer that asked never came back: closed after a week without a word from it, not before.
      const { redis: marks } = await import("../../../lib/redis");
      const { ASKER_AWAY_MS } = await import("../site-permission-request");
      const askerMark = (id: string) => "site-question:asker:" + id;
      const said = (id: string, ago: number) => marks.set(askerMark(id), String(Date.now() - ago));
      const lone = (await sp("/request", onDesktop)).body.asked;
      await vi.waitFor(async () => expect(Number(await marks.get(askerMark(lone.decisionId)))).toBeGreaterThan(Date.now() - 60_000));
      await said(lone.decisionId, ASKER_AWAY_MS - 60_000);
      await sweep();
      expect((await read(lone.decisionId)).status).toBe("PENDING");
      // Every time it asks for the answer it is there again.
      await said(lone.decisionId, ASKER_AWAY_MS);
      expect(await claimOf(lone.decisionId)).toEqual({ status: "pending" });
      await vi.waitFor(async () => expect(Number(await marks.get(askerMark(lone.decisionId)))).toBeGreaterThan(Date.now() - 60_000));
      await sweep();
      expect((await read(lone.decisionId)).status).toBe("PENDING");
      // Without a mark (an older question, an emptied Redis) the week begins now.
      await marks.del(askerMark(lone.decisionId));
      await days(lone.decisionId);
      await sweep();
      expect((await read(lone.decisionId)).status).toBe("PENDING");
      expect(Number(await marks.get(askerMark(lone.decisionId)))).toBeGreaterThan(Date.now() - 60_000);
      await said(lone.decisionId, ASKER_AWAY_MS);
      await sweep();
      expect(await read(lone.decisionId)).toMatchObject({ status: "REJECTED", decidedBy: null, metadata: { closedBy: "system:gone", gone: "asker_gone" } });
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("RUNNING");
      expect(await claimOf(lone.decisionId)).toEqual({ status: "refused", over: true });
      // Allowed while the run waits, and the minutes of the yes end before it goes on: not used, and not called a refusal.
      const slow = (await sp("/request", onDesktop)).body.asked;
      expect(await onComputer(slow, "APPROVED", "desktop")).toBe(200);
      await setRun({ status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" });
      expect(await claimOf(slow.decisionId)).toEqual({ status: "pending" });
      await db.approval.update({ where: { id: slow.decisionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect(await claimOf(slow.decisionId)).toEqual({ status: "refused", over: true });
      await setRun({});

      // The phone: the first grant ran out, the question did not. The phone opens it again while the computer listens.
      const openPhone = async (id: string) => {
        const response = await request(`/approvals/${id}/paired/site`, pair.handle, {});
        return response.status === 200 ? (await response.json() as { approvalId: string }).approvalId : response.status;
      };
      const far = (await sp("/request", onPhone, pair.ownerHandle)).body.asked;
      expect(far).toMatchObject({ waits: true, phoneApprovalId: expect.stringMatching(/^p16_/) });
      expect(await openPhone(far.decisionId)).toBe(404); // nobody listens yet
      expect(await claimOf(far.decisionId)).toEqual({ status: "pending" });
      expect(await openPhone(far.decisionId)).toBe(far.phoneApprovalId); // still to be signed: the same one
      const oldYes = await signedChoice(far.phoneApprovalId, "APPROVED");
      const lapsePhone = async (grantId: string) => {
        const past = new Date(Date.now() - 1000);
        // As if its minutes had passed: the row itself is never moved, so the trigger is put aside for this one write.
        await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
          db.pairedApproval.updateMany({ where: { tenantId, approvalId: grantId }, data: { expiresAt: past } }),
          db.approval.update({ where: { id: grantId }, data: { expiresAt: past } })]);
        await db.run.updateMany({ where: { tenantId, approvals: { some: { id: grantId } } }, data: { deadline: past } });
      };
      await lapsePhone(far.phoneApprovalId);
      await days(far.decisionId);
      expect(await claimOf(far.decisionId)).toEqual({ status: "pending" });
      const twice = await Promise.all([openPhone(far.decisionId), openPhone(far.decisionId)]);
      const fresh = (await openPhone(far.decisionId)) as string;
      expect(fresh).toMatch(/^p16_/);
      expect(fresh).not.toBe(far.phoneApprovalId);
      expect(twice.filter(v => v !== 404 && v !== fresh)).toEqual([]);
      expect(await db.run.count({ where: { tenantId, idempotencyKey: "phone-site:" + far.decisionId } })).toBe(1);
      expect((await request(`/approvals/${far.phoneApprovalId}/paired/decide`, pair.handle, oldYes)).status).not.toBe(200);
      expect(await claimOf(far.decisionId)).toEqual({ status: "pending" });
      expect((await review(fresh)).action).toMatchObject({ input: { approvalId: far.decisionId, authority: { origin }, choice: { duration: "task", surface: "phone" } } });
      expect(await decide(fresh, "APPROVED")).toBe(200);
      expect(await claimOf(far.decisionId)).toMatchObject({ status: "claimed", granted: { actionHash: (await read(far.decisionId)).actionHash } });
      expect(await openPhone(far.decisionId)).toBe(404);
      // Its run ended while it waited for the phone: closed with its copy, and said so.
      const farEnds = (await sp("/request", onPhone, pair.ownerHandle)).body.asked;
      await setRun({ status: "CANCELLED", state: null, completedAt: new Date() });
      expect(await openPhone(farEnds.decisionId)).toBe(404);
      expect(await claimOf(farEnds.decisionId)).toEqual({ status: "refused", over: true });
      expect(await anchorOf(farEnds.phoneApprovalId)).toBe("CANCELLED");
      await setRun({});

      // In the list: whose it is and where it is answered, never the site. Opened there it can only be refused.
      const listed3 = (await sp("/request", onDesktop)).body.asked;
      const get = await fetch(base + "/approvals?status=PENDING", { headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "ADMIN" }, process.env.JWT_SECRET!) } });
      const text = await get.text();
      expect(text).not.toContain("example.org");
      expect(text).toContain('"siteQuestion":{"surface":"desktop","mine":true}');
      // On the run's own page it is no question of the agent either: nobody is offered a field for words.
      const typeOf = (rows: { id: string; type: string }[]) => rows.find(r => r.id === listed3.decisionId)?.type;
      const detail = await fetch(base + "/runs/" + runId, { headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "ADMIN" }, process.env.JWT_SECRET!) } });
      expect([typeOf(JSON.parse(text)), typeOf((await detail.json() as { approvals: [] }).approvals)]).toEqual(["SITE_PERMISSION", "SITE_PERMISSION"]);
      const card3 = await request(`/approvals/${listed3.decisionId}/open`, "", {});
      expect([card3.status, await card3.json()]).toMatchObject([200, { blocked: "other_device", window: null }]);
      // Switched OFF again while it waits: the old rule ends it.
      vi.stubEnv("APPROVALS_WAIT", "false");
      await days(listed3.decisionId);
      expect(await claimOf(listed3.decisionId)).toEqual({ status: "refused" });
      await db.approval.updateMany({ where: { tenantId, runId, status: "PENDING" }, data: { status: "REJECTED" } });

      // A supervised agent is asked about each read only.
      await db.agent.update({ where: { id: agentId }, data: { autonomy: "SUPERVISED" } });
      expect((await sp("/request", onDesktop)).body).toEqual({ asked: null });
      expect((await sp("/request", { ...onDesktop, duration: "once" })).body.asked).toMatchObject({ decisionId: expect.any(String) });
      // A person who may not decide approvals is not asked.
      await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
      expect((await sp("/request", { ...onDesktop, duration: "once" })).body).toEqual({ asked: null });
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
