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
import { PrismaClient } from "@prisma/client";
import { signedApproval } from "@braavo/core";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";

bindEnvToTestDb();

// BRA-428 MOB-04 c / BRA-235 MOB-02 c: the production caller of
// requestExecutionGrant. The owner's live desktop host asks over HTTP (owner
// access token + owner pairing handle) for the phone grant of a dispatched
// effect; the grant goes to the owner session's one verified phone (two
// phones refuse), the approval anchor run is server-created and closed once
// it is no longer needed, and the effect is released to the computer only
// with its signed fetch proof after the phone approved.
it.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL)(
  "asks for the execution grant from the owner's host and releases the effect after the one phone approved",
  async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    const flags = ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
      "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS"];
    for (const key of flags) vi.stubEnv(key, "true");
    const db = makeClient();
    const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL });
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "mob04c");
    const { redis } = await import("../../../lib/redis");
    const { errorHandler } = await import("../../../middleware/error");
    const { hashPassword } = await import("../../auth/password-hash");
    const auth = await import("../../auth/pairing-sessions");
    const { authRouter } = await import("../../auth/auth.router");
    const { pairingRouter } = await import("../../device-pairing/router");
    const { executorRouter } = await import("../executor.router");
    const app = express();
    app.set("trust proxy", "loopback");
    const { capturePairingHandle } = await import("../../device-pairing/handle");
    app.use(capturePairingHandle);
    app.use(express.json());
    app.use("/auth", authRouter);
    app.use("/device-pairing/v1", pairingRouter(protocol, (action) => db.$transaction(action)));
    app.use("/executor/v1", executorRouter());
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
      const known = new Set<string>();
      async function session(side: "phone" | "owner") {
        const response = await request("/auth/pairing-session", "", { side, password });
        expect(response.status).toBe(201);
        const { handle: secret } = (await response.json()) as { handle: string };
        const rows = await db.pairingSession.findMany({ where: { ...account, side }, select: { id: true } });
        const fresh = rows.map(r => r.id).filter(id => !known.has(id));
        expect(fresh).toHaveLength(1);
        known.add(fresh[0]);
        return { secret, scope: { ...account, sessionId: fresh[0] } };
      }
      type Owner = Awaited<ReturnType<typeof session>>;
      // Real enrollment of a phone for an owner pairing session (G16).
      const pair = async (owner: Owner) => {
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
        return { owner, phone: phone.scope, phoneSecret: phone.secret, publicKey, sign, binding, challengeHash };
      };
      // Owner session A: one phone. Owner session B: two phones.
      const ownerA = await session("owner");
      const phoneA = await pair(ownerA);
      const ownerB = await session("owner");
      const phoneB1 = await pair(ownerB);
      const phoneB2 = await pair(ownerB);
      expect(await db.deviceCredential.count({ where: { tenantId, sessionId: ownerB.scope.sessionId, revokedAt: null } }))
        .toBe(2);

      const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const { createRedisRegistryStore } = await import("../../relay/registry-store");
      const { statement, computerIdFor } = await import("../executor-contract");
      const x = await import("../executor-dispatch");
      const { readPairedReview, commitPairedDecision } = await import("../../../lib/paired-outbox");
      const { requestExecutionGrant } = await import("../execution-grant");
      const { configureCredentialExecutor } = await import("../../../lib/device-credential-store");
      const transaction: AuthorityTransaction = (work) =>
        pairing.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          return work(tx);
        });

      // Live desktop host (sender side of the delivery).
      const relaySessionId = randomUUID();
      await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
        status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");

      // Executing run, one running step, an enrolled computer with a real key,
      // a signed claim and acknowledgement, and one dispatched effect.
      const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, account, companyId));
      const data = { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId };
      const executing = await db.$transaction(async (tx) => {
        await joinWorkSession(tx, account, companyId, sessionId);
        return tx.run.create({ data: { ...data, trigger: "manual", status: "PENDING" } });
      });
      await db.run.update({ where: { id: executing.id }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const { id: stepId } = await db.runStep.create({ data: { runId: executing.id, stepIndex: 0, name: "write",
        reasoning: "test", status: "RUNNING", startedAt: attempt, input: { path: "notes.md", text: "synthetic" } } });
      const revision = Number((await db.workSession.findUniqueOrThrow({ where: { id: sessionId } })).revision);
      const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const computerKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
      const csign = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
        k.privateKey, new TextEncoder().encode(input))).toString("base64url");
      const host = { computerId: computerIdFor(account, computerKey), keyId: "desk", connectionId: randomUUID() };
      const enrolled = { computerId: host.computerId, keyId: host.keyId, publicKey: computerKey, issuedAtMs: Date.now() };
      expect(await x.enrollExecutor(account, { ...enrolled, signature: await csign(statement.enroll(account, enrolled)) }))
        .toEqual({ computerId: host.computerId, keyId: host.keyId });
      const binding = { ...account, runId: executing.id, stepId, attempt, sessionId, revision };
      const claim = { ...host, issuedAtMs: Date.now() };
      const assignmentId = (await x.claimAssignment(account, binding,
        { ...claim, signature: await csign(statement.claim(binding, claim)) }))!;
      const report = { ...host, assignmentId, sequence: 1, event: "running", issuedAtMs: Date.now() };
      expect(await x.reportAssignment(account, { ...report, signature: await csign(statement.report(account, report)) })).toBe(true);
      const dispatched = (await x.dispatchEffect(account, assignmentId))!;
      expect(dispatched.effectId).toEqual(expect.any(String));
      await db.executionAssignment.update({ where: { id: assignmentId }, data: { expiresAt: new Date(Date.now() + 120_000) } });

      const ask = (handle: string, p: { binding: { deviceId: string; keyId: string }; challengeHash: string },
        over: Record<string, unknown> = {}, assignment = assignmentId) =>
        request(`/executor/v1/assignments/${assignment}/grant`, handle, { relaySessionId, surface: "desktop",
          requestId: randomUUID(), ...p.binding, challengeHash: p.challengeHash, ...over });
      const effectPath = async (signWith = csign) => {
        const q = { ...host, issuedAtMs: Date.now() };
        const signature = await signWith(statement.fetch(account, { ...q, assignmentId }));
        return `/executor/v1/assignments/${assignmentId}/effect?` + new URLSearchParams({ ...q,
          issuedAtMs: String(q.issuedAtMs), signature }).toString();
      };
      // The phone answers one question as its owner tapped.
      const answer = async (approvalId: string, decision: "APPROVED" | "REJECTED") => {
        const asked = await db.pairedApproval.findUniqueOrThrow({ where: { approvalId } });
        const review = (await runWithTenant(tenantId, () => transaction((tx) => readPairedReview(tx, phoneA.phone, approvalId))))!;
        const payload = { ...ownerA.scope, deviceId: review.deviceId, keyId: review.keyId, nonce: review.nonce,
          approvalId, decision, runId: asked.runId, actionHash: asked.actionHash,
          actionId: asked.localActionId, expiresAtMs: review.binding.expiresAt.getTime() };
        const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload,
          signature: await phoneA.sign(signedApproval.signingInput(payload)!) };
        expect(await runWithTenant(tenantId, () => transaction((tx) =>
          commitPairedDecision(tx, phoneA.phone, approvalId, decision, envelope)))).toBe(true);
        return review;
      };
      const anchorOf = async (approvalId: string) => (await db.run.findUniqueOrThrow({ where: {
        id: (await db.pairedApproval.findUniqueOrThrow({ where: { approvalId } })).runId } })).status;
      const anchors = () => db.run.findMany({ where: { tenantId, id: { startsWith: "pex_" } },
        select: { id: true, status: true, state: true, workspaceId: true, pipelineId: true, ownerUserId: true,
          deadline: true, completedAt: true }, orderBy: { createdAt: "asc" } });

      // No pairing executor configured: refused before anything is written.
      expect((await ask(ownerA.secret, phoneA)).status).toBe(409);
      configureCredentialExecutor(transaction);

      // Two verified phones on owner session B: refused, through the route and
      // directly, whichever of the two the owner names. Nothing is issued and
      // every anchor opened for these asks is closed again.
      expect((await ask(ownerB.secret, phoneB1)).status).toBe(409);
      expect((await ask(ownerB.secret, phoneB2)).status).toBe(409);
      const direct = await runWithTenant(tenantId, async () => {
        const id = "pex_" + randomUUID();
        await db.run.create({ data: { ...data, id, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
          deadline: new Date(Date.now() + 120_000) } });
        return requestExecutionGrant(transaction, { owner: ownerB.scope, effectId: dispatched.effectId,
          phone: { ...phoneB1.binding, challengeHash: phoneB1.challengeHash },
          attest: async () => ({ runId: id, companyId, pipelineId, surface: "desktop", relaySessionId,
            localActionId: randomUUID() }) });
      });
      expect(direct).toBeNull();
      expect(await db.approval.count({ where: { tenantId } })).toBe(0);
      expect(await db.pairedOutbox.count({ where: { tenantId } })).toBe(0);
      const refused = await anchors();
      expect(refused.filter(r => r.status === "WAITING_APPROVAL")).toHaveLength(1); // the direct one above
      expect(refused.filter(r => r.status === "CANCELLED")).toHaveLength(2);

      // Other refusals on owner session A: no handle, the phone's handle, a
      // wrong expected phone, a body field too many, an unknown assignment,
      // flags off. Nothing issued.
      expect((await ask("", phoneA)).status).toBe(409);
      expect((await ask(phoneA.phoneSecret, phoneA)).status).toBe(409);
      expect((await ask(ownerA.secret, { ...phoneA, challengeHash: "0".repeat(64) })).status).toBe(409);
      expect((await ask(ownerA.secret, phoneA, { effectId: dispatched.effectId })).status).toBe(409);
      expect((await ask(ownerA.secret, phoneA, {}, randomUUID())).status).toBe(409);
      vi.stubEnv("EXECUTION_GRANTS", "false");
      expect((await ask(ownerA.secret, phoneA)).status).toBe(409);
      vi.stubEnv("EXECUTION_GRANTS", "true");
      expect(await db.approval.count({ where: { tenantId } })).toBe(0);
      // An anchor whose deadline passed is closed by the next ask.
      const stale = "pex_" + randomUUID();
      await db.run.create({ data: { ...data, id: stale, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
        deadline: new Date(Date.now() - 1_000) } });

      // BIL-02: a click the phone never approved: refused before the phone is
      // asked and before an anchor is opened.
      const setInput = (value: object) => db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.runStep.update({ where: { id: stepId }, data: { input: value } });
      });
      const opened = (await anchors()).length;
      await setInput({ kind: "computer.effect", v: 2, approvalId: "p16_none", actionHash: "v1:" + "a".repeat(64),
        app: "com.apple.Notes", op: "click", x: 1, y: 2, value: "1", pngSha256: "c".repeat(64) });
      expect((await ask(ownerA.secret, phoneA)).status).toBe(409);
      expect((await anchors()).length).toBe(opened);
      // BIL-02 e: a text needs a desktop that says where it goes; a click and a plain step take no target.
      const target = { appName: "Notes", windowId: 7, windowTitle: "Shopping", field: { role: "text field", label: "Body" } };
      const typed = { kind: "computer.effect", v: 2, approvalId: null, actionHash: null, app: "com.apple.Notes", op: "type",
        x: null, y: null, value: "private words", pngSha256: null };
      await setInput(typed);
      for (const over of [{}, { surface: "cli" }, { surface: "cli", target }]) {
        const old = await ask(ownerA.secret, phoneA, over);
        expect(old.status).toBe(409);
        expect(await old.json()).toEqual("surface" in over
          ? { error: "desktop_required", message: expect.stringContaining("Start it in the Braavolabs desktop app") }
          : { error: "update_required", message: expect.stringContaining("Update Braavolabs on the computer") });
      }
      for (const bad of [{ ...target, field: null }, { ...target, windowId: 0 }, { ...target, windowTitle: "a".repeat(501) }, { ...target, note: "" }])
        expect(await (await ask(ownerA.secret, phoneA, { target: bad })).json()).toEqual({ error: "refused" });
      await setInput({ ...typed, value: "a".repeat(8_191) });
      expect((await ask(ownerA.secret, phoneA, { target })).status).toBe(409);
      await setInput({ path: "notes.md", text: "synthetic" });
      expect((await ask(ownerA.secret, phoneA, { target })).status).toBe(409);
      // EK2-04: the terminal asks for a remote command only, never for a text or a list the phone cannot name.
      for (const other of [{ path: "notes.md", text: "synthetic" }, ["ssh deploy@build.example uptime"]]) {
        await setInput(other);
        const answer = await ask(ownerA.secret, phoneA, { surface: "cli" });
        expect([answer.status, await answer.json()]).toEqual([409, { error: "not_a_remote_command", message: expect.any(String) }]);
      }
      expect((await anchors()).length).toBe(opened);
      expect(await db.approval.count({ where: { tenantId } })).toBe(0);
      await setInput({ path: "notes.md", text: "synthetic" });

      // A question the phone denied, one that was taken back and one nobody answered in time: each ends its anchor
      // and lets the computer ask again. None of them releases the work.
      const askPhone = async () => {
        const response = await ask(ownerA.secret, phoneA);
        expect(response.status).toBe(201);
        return ((await response.json()) as { approvalId: string }).approvalId;
      };
      const denied = await askPhone();
      expect((await ask(ownerA.secret, phoneA)).status).toBe(409);
      await answer(denied, "REJECTED");
      expect(await anchorOf(denied)).toBe("WAITING_APPROVAL");
      expect((await request(await effectPath(), "")).status).toBe(204);
      expect(await anchorOf(denied)).toBe("CANCELLED");
      const asOwner = (work: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) => db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await work(tx);
      });
      const revoked = await askPhone();
      await answer(revoked, "APPROVED");
      await asOwner(tx => tx.pairedApproval.update({ where: { approvalId: revoked }, data: { revokedAt: new Date() } }));
      expect((await request(await effectPath(), "")).status).toBe(204);
      expect(await anchorOf(revoked)).toBe("CANCELLED");
      const unanswered = await askPhone();
      expect((await ask(ownerA.secret, phoneA)).status).toBe(409);
      const past = new Date(Date.now() - 1_000);
      await asOwner(async tx => {
        const { runId } = await tx.pairedApproval.update({ where: { approvalId: unanswered }, data: { expiresAt: past } });
        await tx.run.update({ where: { id: runId }, data: { deadline: past } });
      });
      expect((await request(await effectPath(), "")).status).toBe(204);
      expect(await anchorOf(unanswered)).toBe("WAITING_APPROVAL");
      const asked = await db.approval.count({ where: { tenantId } });
      expect(asked).toBe(3);
      expect(await db.approval.count({ where: { tenantId, consumedAt: { not: null } } })).toBe(0);

      // The one phone of owner session A: sent, with sender and target record.
      // BIL-02: a request that prompted nobody does not use its id up, so a host
      // that lost the reply reaches the phone by repeating the same id.
      const requestId = randomUUID();
      expect((await ask(ownerA.secret, { ...phoneA, challengeHash: "0".repeat(64) }, { requestId })).status).toBe(409);
      const sent = await ask(ownerA.secret, phoneA, { requestId });
      expect(sent.status).toBe(201);
      const out = (await sent.json()) as { approvalId: string; effectId: string; phone: { deviceId: string; keyId: string } };
      expect(out).toEqual({ approvalId: expect.stringMatching(/^p16_/), effectId: dispatched.effectId, phone: phoneA.binding });
      expect((await db.run.findUniqueOrThrow({ where: { id: stale } })).status).toBe("CANCELLED");
      expect(await anchorOf(unanswered)).toBe("CANCELLED");
      const bound = await db.pairedApproval.findUniqueOrThrow({ where: { approvalId: out.approvalId } });
      expect(bound).toMatchObject({ ownerSessionId: ownerA.scope.sessionId, phoneSessionId: phoneA.phone.sessionId,
        publicKey: phoneA.publicKey, relaySessionId, surface: "desktop", localTaskId: assignmentId,
        companyId, pipelineId, claimedAt: expect.any(Date) });
      expect(bound.runId).toMatch(/^pex_/);
      const anchor = await db.run.findUniqueOrThrow({ where: { id: bound.runId } });
      expect(anchor).toMatchObject({ status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", workspaceId: companyId,
        pipelineId, ownerUserId: userId, completedAt: null });
      // The anchor is never resumed into execution (the runner and transition guard refuse it).
      const { transitionRun } = await import("../transition");
      expect(await db.$transaction((tx) => transitionRun(tx, bound.runId, "RESUMING", { tenantId })))
        .toMatchObject({ ok: false, reason: "illegal_transition" });
      expect(await db.pairedOutbox.findMany({ where: { tenantId, approvalId: out.approvalId }, select: { approvalId: true, deviceId: true, keyId: true } }))
        .toEqual([{ approvalId: out.approvalId, ...phoneA.binding }]);
      // The same request id, or a second grant while this one is live, refuses.
      expect((await ask(ownerA.secret, phoneA, { requestId })).status).toBe(409);
      expect((await ask(ownerA.secret, phoneA)).status).toBe(409);
      expect(await db.approval.count({ where: { tenantId } })).toBe(asked + 1);

      // Undecided: the computer still gets nothing.
      expect((await request(await effectPath(), "")).status).toBe(204);
      // The phone approves.
      const review = await answer(out.approvalId, "APPROVED");
      expect(review.action.toolName).toBe("run.executor.effect.v1");

      // A forged fetch (right values, another key) or the bare connection id gets nothing.
      const forger = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const forge = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
        forger.privateKey, new TextEncoder().encode(input))).toString("base64url");
      expect((await request(await effectPath(forge), "")).status).toBe(204);
      expect((await request(`/executor/v1/assignments/${assignmentId}/effect?computerId=${host.computerId}` +
        `&connectionId=${host.connectionId}`, "")).status).toBe(204);
      expect((await db.approval.findUniqueOrThrow({ where: { id: out.approvalId } })).consumedAt).toBeNull();

      // The signed fetch consumes the grant once and releases the work; the
      // anchor is closed.
      const signedFetch = await effectPath();
      const released = await request(signedFetch, "");
      expect(released.status).toBe(200);
      // The address of that request, read in a log a moment later, gets nothing, while the computer goes on below.
      expect((await request(signedFetch, "")).status).toBe(204);
      const work = (await released.json()) as { effectId: string; grant: { approvalId: string; startBy: string; startWithinMs: number } };
      expect(work).toMatchObject({ effectId: dispatched.effectId, grant: { approvalId: out.approvalId } });
      expect(work.grant.startWithinMs).toBeGreaterThan(0);
      expect(work.grant.startWithinMs).toBeLessThanOrEqual(120_000); // the lease, extended above
      expect((await db.approval.findUniqueOrThrow({ where: { id: out.approvalId } })).consumedAt).toEqual(expect.any(Date));
      expect(await db.run.findUniqueOrThrow({ where: { id: bound.runId } })).toMatchObject({ status: "CANCELLED",
        state: "CANCELLED", completedAt: expect.any(Date) });
      // The executing run is untouched.
      expect((await db.run.findUniqueOrThrow({ where: { id: executing.id } })).status).toBe("RUNNING");
      // A lost reply re-reads the same work under the same grant.
      const again = (await (await request(await effectPath(), "")).json()) as typeof work;
      expect(again.grant.approvalId).toBe(out.approvalId);
      // AJS-08: the phone's signed Stop names the executing run, not the closed approval anchor.
      vi.stubEnv("PAIRED_PHONE_STOP", "true");
      const { readPairedStop, commitPairedStop, rereadPairedStop } = await import("../../device-pairing/stop-claim");
      const { stopSigningInput } = await import("../../device-pairing/stop-authority");
      const fields = (await runWithTenant(tenantId, () => transaction(tx => readPairedStop(tx, phoneA.phone, out.approvalId))))!;
      expect(fields).toEqual({ ...ownerA.scope, ...phoneA.binding, runId: executing.id, relaySessionId });
      const signStop = async (over: object = {}) => {
        const stop = { ...fields, nonce: randomUUID().replace(/-/g, ""), expiresAtMs: Date.now() + 60_000, ...over };
        return { protocol: "braavo.signed-stop", version: 1, algorithm: "ES256", payload: stop,
          signature: await phoneA.sign(stopSigningInput(stop)!) };
      };
      const stopWith = (stop: unknown) => runWithTenant(tenantId, () => transaction(tx =>
        commitPairedStop(tx, phoneA.phone, out.approvalId, stop)));
      expect(await stopWith(await signStop({ runId: bound.runId }))).toBeNull();
      // Straight at the definer: a third run of the same owner and pipeline has no part in this grant.
      const third = await db.run.create({ data: { ...data, trigger: "manual", status: "RUNNING" } });
      const claimed = (runId: string) => runWithTenant(tenantId, () => transaction(tx => tx.$queryRaw<{ id: string | null }[]>`
        SELECT public.commit_signed_paired_stop(${tenantId},${userId},${ownerA.scope.sessionId},${phoneA.phone.sessionId},
          ${phoneA.publicKey},${phoneA.binding.deviceId},${phoneA.binding.keyId},${runId},${relaySessionId},
          ${randomUUID().replace(/-/g, "")},${BigInt(Date.now() + 60_000)})::text AS id`));
      expect(await claimed(third.id)).toEqual([{ id: null }]);
      const stop = await signStop();
      expect(await stopWith(stop)).toMatchObject({ receipt: { decision: "STOPPED" },
        attempt: { runId: executing.id, nonce: stop.payload.nonce } });
      expect(await stopWith(stop)).toBeNull();
      expect(await runWithTenant(tenantId, () => transaction(tx =>
        rereadPairedStop(tx, phoneA.phone, out.approvalId, stop.payload.nonce)))).toMatchObject({ attempt: { runId: executing.id } });
      expect(await db.$queryRaw`SELECT run_id FROM paired_audit.stops WHERE tenant_id = ${tenantId}`)
        .toEqual([{ run_id: executing.id }]);
      expect((await db.run.findUniqueOrThrow({ where: { id: executing.id } })).status).toBe("RUNNING"); // a record only
      // Now settled: no further grant can be asked for this assignment.
      const body = { ...host, effectId: dispatched.effectId, outcome: "succeeded", resultHash: "a".repeat(64), issuedAtMs: Date.now() };
      expect(await x.settleEffect(account, { ...body, signature: await csign(statement.settle(account,
        { ...body, assignmentId, effectHash: dispatched.effectHash })) })).toMatchObject({ status: "settled" });
      expect((await ask(ownerA.secret, phoneA)).status).toBe(409);
      expect(await db.approval.count({ where: { tenantId } })).toBe(asked + 1);
    } finally {
      server.close();
      await db.approval.deleteMany({ where: { tenantId } });
      await dropTenants(db, [tenantId]);
      await Promise.all([pairing.$disconnect(), db.$disconnect()]);
      const { prisma } = await import("../../../lib/db");
      await prisma.$disconnect();
      redis.disconnect();
      vi.unstubAllEnvs();
    }
  },
  120000,
);
