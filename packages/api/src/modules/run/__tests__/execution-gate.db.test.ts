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
import { computeActionHash } from "../../approval/exact-action";
import { computerAction } from "../../agent/computer-step";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";

bindEnvToTestDb();

// BRA-428 MOB-04 b, c: the executor consumes the MOB-02 execution grant once
// before the effect reaches the computer, and a result is recorded and
// believed only when a consumed grant binds that same effect. Two phones'
// grants for one effect, read at once, consume exactly once.
it.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL)(
  "releases an effect only under one consumed grant and matches the result to it",
  async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
      "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS"])
      vi.stubEnv(key, "true");
    const db = makeClient();
    const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL });
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "mob04b");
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
      const known = new Set<string>();
      // Real enrollment of one phone per owner session through the pairing routes (G16).
      const pair = async () => {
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
      };
      const phoneA = await pair();
      const phoneB = await pair();

      const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const { createRedisRegistryStore } = await import("../../relay/registry-store");
      const { statement, computerIdFor, dispatchStatement, stepDigest } = await import("../executor-contract");
      const x = await import("../executor-dispatch");
      const { issuePairedGrant, pairedOutbox, readPairedReview, commitPairedDecision } = await import("../../../lib/paired-outbox");
      const { requestExecutionGrant, consumeExecutionGrant } = await import("../execution-grant");
      const gate = await import("../execution-gate");
      const { runStepOnComputer } = await import("../executor-worker");
      const { configureCredentialExecutor } = await import("../../../lib/device-credential-store");
      let held: (() => Promise<void>) | undefined; // once, after the work and before its commit
      const transaction: AuthorityTransaction = (work) =>
        pairing.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          const done = await work(tx);
          const then = held;
          held = undefined;
          await then?.();
          return done;
        });

      // Live desktop host (sender side of each delivery).
      const relaySessionId = randomUUID();
      await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
        status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");

      // Executing run, one running step, an enrolled computer with a real key,
      // a signed claim and acknowledgement, and one dispatched effect.
      const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, account, companyId));
      const data = { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId };
      const anchor = await db.$transaction(async (tx) => {
        await joinWorkSession(tx, account, companyId, sessionId);
        return tx.run.create({ data: { ...data, trigger: "manual", status: "PENDING" } });
      });
      await db.run.update({ where: { id: anchor.id }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const { id: stepId } = await db.runStep.create({ data: { runId: anchor.id, stepIndex: 0, name: "write",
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
      const binding = { ...account, runId: anchor.id, stepId, attempt, sessionId, revision };
      const claim = { ...host, issuedAtMs: Date.now() };
      const assignmentId = (await x.claimAssignment(account, binding,
        { ...claim, signature: await csign(statement.claim(binding, claim)) }))!;
      expect(assignmentId).toMatch(/^[0-9a-f-]{36}$/);
      const report = { ...host, assignmentId, sequence: 1, event: "running", issuedAtMs: Date.now() };
      expect(await x.reportAssignment(account, { ...report, signature: await csign(statement.report(account, report)) })).toBe(true);
      const dispatched = (await x.dispatchEffect(account, assignmentId))!;
      expect(dispatched.effectId).toEqual(expect.any(String));
      // Keep the 15 s lease live for the whole test on a slow runner.
      await db.executionAssignment.update({ where: { id: assignmentId }, data: { expiresAt: new Date(Date.now() + 120_000) } });
      const settle = async (outcome = "succeeded") => {
        const body = { ...host, effectId: dispatched.effectId, outcome, resultHash: "a".repeat(64), issuedAtMs: Date.now() };
        return x.settleEffect(account, { ...body, signature: await csign(statement.settle(account,
          { ...body, assignmentId, effectHash: dispatched.effectHash })) });
      };
      // MOB-04 c: every read carries the signed `fetch` proof of the enrolled
      // computer key for the connection its claim signed.
      type Over = { connectionId?: string; computerId?: string; keyId?: string; issuedAtMs?: number; assignment?: string;
        signWith?: (input: string) => Promise<string> };
      const fetchProof = async (o: Over = {}) => {
        const body = { computerId: o.computerId ?? host.computerId, keyId: o.keyId ?? host.keyId,
          connectionId: o.connectionId ?? host.connectionId, issuedAtMs: o.issuedAtMs ?? Date.now() };
        const signature = await (o.signWith ?? csign)(statement.fetch(account, { ...body, assignmentId: o.assignment ?? assignmentId }));
        return { ...body, issuedAtMs: String(body.issuedAtMs), signature };
      };
      const release = async (o: Over = {}, via: AuthorityTransaction | undefined = transaction) =>
        gate.releaseAssignedWork(account, assignmentId, await fetchProof(o), via);
      const forger = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const forge = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
        forger.privateKey, new TextEncoder().encode(input))).toString("base64url");
      const consumptions = async () => (await db.$queryRaw<{ approval_id: string }[]>`SELECT approval_id
        FROM execution_grant_consumptions WHERE effect_id = ${dispatched.effectId}::uuid`).map(r => r.approval_id);

      // Grants required, none issued: no work, no settlement, nothing consumed.
      expect(await release()).toBeNull();
      // No pairing executor configured yet: the settlement check refuses.
      expect(await gate.settlementBound(account, dispatched.effectId, host.computerId)).toBe(false);
      configureCredentialExecutor(transaction);
      expect(await settle()).toBeNull();
      expect((await x.readSettlement(account, dispatched.effectId))?.status).toBe("unknown");

      // One grant per phone for the same effect. Issue refuses a second live
      // grant for one assignment; two phones asking at once can still both
      // get one (that check is a read), modelled here by hiding A while B is
      // issued. The effect-keyed consumption must hold regardless.
      const approvalRun = async () => {
        const id = randomUUID();
        await db.run.create({ data: { ...data, id, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
          deadline: new Date(Date.now() + 120_000) } });
        return id;
      };
      type Phone = Awaited<ReturnType<typeof pair>>;
      const ask = async (p: Phone, localActionId: string) => {
        const runId = await approvalRun();
        const record = await runWithTenant(tenantId, () => requestExecutionGrant(transaction, {
          owner: p.owner, effectId: dispatched.effectId, phone: { ...p.binding, challengeHash: p.challengeHash },
          attest: async () => ({ runId, companyId, pipelineId, surface: "desktop", relaySessionId, localActionId }),
        }));
        expect(record).not.toBeNull();
        return { approvalId: record!.approvalId, actionHash: record!.actionHash, runId };
      };
      const approve = async (p: Phone, g: { approvalId: string; actionHash: string; runId: string }, actionId: string) => {
        const review = (await runWithTenant(tenantId, () => transaction((tx) => readPairedReview(tx, p.phone, g.approvalId))))!;
        const payload = { ...p.owner, deviceId: review.deviceId, keyId: review.keyId, nonce: review.nonce,
          approvalId: g.approvalId, decision: "APPROVED", runId: g.runId, actionHash: g.actionHash, actionId,
          expiresAtMs: review.binding.expiresAt.getTime() };
        const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload,
          signature: await p.sign(signedApproval.signingInput(payload)!) };
        expect(await runWithTenant(tenantId, () => transaction((tx) =>
          commitPairedDecision(tx, p.phone, g.approvalId, "APPROVED", envelope, true)))).toBe(true);
      };
      const hide = (approvalId: string, revoked: boolean) => db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`UPDATE paired_approvals SET revoked_at = ${revoked ? new Date() : null}
          WHERE approval_id = ${approvalId}`;
      });
      const grantA = await ask(phoneA, "act-a");
      // Not yet approved: still nothing to release.
      expect(await release()).toBeNull();
      await hide(grantA.approvalId, true);
      const grantB = await ask(phoneB, "act-b");
      await hide(grantA.approvalId, false);
      expect(await db.pairedApproval.count({ where: { tenantId, localTaskId: assignmentId, revokedAt: null } })).toBe(2);
      await approve(phoneA, grantA, "act-a");
      await approve(phoneB, grantB, "act-b");
      const consumedAt = async () => (await db.approval.findMany({ where: { id: { in: [grantA.approvalId, grantB.approvalId] } },
        select: { id: true, consumedAt: true } })).filter(a => a.consumedAt).map(a => a.id);

      // Refusals that consume nothing: another connection, another computer,
      // a malformed connection.
      expect(await release({ connectionId: randomUUID() })).toBeNull();
      expect(await release({ computerId: randomUUID() })).toBeNull();
      expect(await release({ connectionId: "not-a-uuid" })).toBeNull();
      // MOB-04 c: a forged connection is refused and consumes nothing: the bare
      // connection id of the live claim without a proof, the right values signed
      // by another key, a stale proof, a proof for another assignment or key id.
      const bare = { computerId: host.computerId, connectionId: host.connectionId };
      expect(await gate.releaseAssignedWork(account, assignmentId, bare, transaction)).toBeNull();
      expect(await gate.releaseAssignedWork(account, assignmentId,
        { ...(await fetchProof()), signature: "A".repeat(86) }, transaction)).toBeNull();
      expect(await release({ signWith: forge })).toBeNull();
      expect(await release({ issuedAtMs: Date.now() - 60_000 })).toBeNull();
      expect(await release({ issuedAtMs: Date.now() + 60_000 })).toBeNull();
      expect(await release({ assignment: randomUUID() })).toBeNull();
      expect(await release({ keyId: "other" })).toBeNull();
      expect(await gate.releaseAssignedWork(account, randomUUID(), await fetchProof(), transaction)).toBeNull();
      expect(await x.verifyFetch(account, assignmentId, await fetchProof({ signWith: forge }))).toBeNull();
      expect(await x.verifyFetch(account, assignmentId, await fetchProof()))
        .toEqual({ computerId: host.computerId, connectionId: host.connectionId });
      expect(await consumedAt()).toEqual([]);
      // Flag off: the MOB-04 contract is unchanged and consumes nothing.
      vi.stubEnv("EXECUTION_GRANTS", "false");
      expect(await gate.releaseAssignedWork(account, assignmentId, { computerId: host.computerId }, transaction))
        .toMatchObject({ effectId: dispatched.effectId, status: "unknown" });
      const ungranted = await release();
      expect(ungranted).not.toBeNull();
      expect(ungranted).not.toHaveProperty("grant");
      vi.stubEnv("EXECUTION_GRANTS", "true");
      expect(await consumedAt()).toEqual([]);

      // BIL-02: the step is a supervised click. The phone approved one exact
      // click; the gate releases only that point and picture, and refusing
      // spends no grant. Its triggers are off so that only the step's input changes.
      const setInput = (value: object) => db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.runStep.update({ where: { id: stepId }, data: { input: value } });
      });
      const clickRun = await approvalRun();
      const at = Date.now();
      const preview = { op: "click", relaySessionId, localTaskId: assignmentId, localActionId: "act-click", computerSessionId: "control-1",
        bundleId: "com.apple.Notes", windowId: 2, revision: 7, assignment: { computerId: host.computerId, connectionId: host.connectionId,
          sessionId, runId: anchor.id, stepId, attemptMs: attempt.getTime(), revision },
        pngSha256: "c".repeat(64), pointsWidth: 200, pointsHeight: 100, x: 3, y: 4, capturedAtMs: at, expiresAtMs: at + 60_000 };
      const clickAction = computerAction(tenantId, clickRun, preview);
      const clickHash = computeActionHash(clickAction);
      const clickId = await runWithTenant(tenantId, () => transaction(async (tx) => {
        const id = await issuePairedGrant((work) => work(tx), async () => ({ action: clickAction, description: "Supervised computer click",
          original: { tenantId, runId: clickRun, companyId, pipelineId, recipientUserId: userId, surface: "desktop", relaySessionId,
            localTaskId: assignmentId, localActionId: "act-click", publicKey: phoneA.publicKey, ownerSessionId: phoneA.owner.sessionId,
            phoneSessionId: phoneA.phone.sessionId, actionHash: clickHash } }));
        const row = await pairedOutbox(transaction).lock(tx, phoneA.owner, { side: "owner", relaySessionId, localActionId: "act-click" });
        expect(await pairedOutbox(transaction).claimAndEnqueue(tx, row!, { kind: "approval", id: id! })).toBe(true);
        return id!;
      }));
      const click = { kind: "computer.effect", v: 2, approvalId: clickId, actionHash: clickHash, app: "com.apple.Notes", op: "click",
        x: 3, y: 4, value: "7", pngSha256: "c".repeat(64) };
      await setInput(click);
      expect(await release()).toBeNull(); // the phone has not decided the click
      await approve(phoneA, { approvalId: clickId, actionHash: clickHash, runId: clickRun }, "act-click");
      for (const over of [{ pngSha256: "d".repeat(64) }, { x: 4 }, { value: "8" }, { approvalId: grantA.approvalId }, { v: 1 }]) {
        await setInput({ ...click, ...over });
        expect(await release()).toBeNull();
      }
      await setInput(click);
      await hide(clickId, true);
      expect(await release()).toBeNull(); // the approval was withdrawn
      await hide(clickId, false);
      expect(await consumedAt()).toEqual([]);
      const { effectReviewed } = await import("../effect-input");
      expect(await effectReviewed(transaction, account, host.computerId, dispatched.effectId, click)).toBe(true);
      expect(await effectReviewed(transaction, { ...account, userId: randomUUID() }, host.computerId, dispatched.effectId, click)).toBe(false);
      expect(await effectReviewed(transaction, account, host.computerId, randomUUID(), click)).toBe(false);

      // A text, keys or a scroll: the phone's yes to the grant showed no word of them. Neither read nor consumed.
      const consumeAs = (approvalId: string) => runWithTenant(tenantId, () => consumeExecutionGrant(transaction,
        { owner: account, approvalId, effectId: dispatched.effectId, ...host }));
      const bare2 = { ...click, x: null, y: null, pngSha256: null };
      for (const input of [{ ...bare2, op: "type", value: "a shell command\n" }, { ...bare2, op: "key", value: "cmd+s" },
        { ...click, op: "scroll", value: "0,-120", pngSha256: null }]) {
        await setInput(input);
        expect(await release(), input.op).toBeNull();
        expect(await consumeAs(grantA.approvalId), input.op).toBeNull();
      }
      // BIL-02 e: in their own form a grant without a review does not serve them either, and one with a review
      // serves exactly what it shows. The consumption is rolled back each time: the effect stays free for the test below.
      const probe = async (approvalId: string, who = account) => {
        let horizon: unknown = "not reached";
        await runWithTenant(tenantId, () => consumeExecutionGrant((work) => transaction(async (tx) => {
          horizon = await work(tx);
          throw new Error("rolled back");
        }), { owner: who, approvalId, effectId: dispatched.effectId, ...host }));
        return horizon;
      };
      const { inputReview } = await import("../effect-review");
      const { effectInputSchema } = await import("../effect-input");
      const own = { kind: "computer.effect", v: 2, approvalId: null, actionHash: null, app: "com.apple.Notes", pngSha256: null };
      const place = { appName: "Notes", windowId: 7, windowTitle: "Private title", field: { role: "text field", label: "Body" } };
      const typed = { ...own, op: "type", x: null, y: null, value: "private words\r\n\u200b" };
      for (const input of [typed, { ...own, op: "key", x: null, y: null, value: "cmd+s" }, { ...own, op: "scroll", x: 3, y: 4, value: "0,-120" }]) {
        await setInput(input);
        expect(await release(), input.op).toBeNull();
        expect(await probe(grantA.approvalId), input.op).toBeNull();
      }
      await setInput(typed);
      for (const id of [grantA.approvalId, grantB.approvalId, clickId]) await hide(id, true); // one live grant per assignment
      const shownRun = await approvalRun();
      const shownGrant = (await runWithTenant(tenantId, () => requestExecutionGrant(transaction, {
        owner: phoneA.owner, effectId: dispatched.effectId, phone: { ...phoneA.binding, challengeHash: phoneA.challengeHash },
        review: inputReview(effectInputSchema.parse(typed), place)!,
        attest: async () => ({ runId: shownRun, companyId, pipelineId, surface: "desktop", relaySessionId, localActionId: "act-type" }),
      })))!;
      expect(await probe(shownGrant.approvalId)).toBeNull(); // nobody said yes
      const seen = (await runWithTenant(tenantId, () => transaction((tx) => readPairedReview(tx, phoneA.phone, shownGrant.approvalId))))!;
      expect((seen.action.input as { review: unknown }).review).toEqual({ kind: "computer.input.v1", app: "com.apple.Notes", op: "type",
        value: typed.value, x: null, y: null, target: place });
      const fields = { ...phoneA.owner, deviceId: seen.deviceId, keyId: seen.keyId, nonce: seen.nonce, approvalId: shownGrant.approvalId,
        decision: "APPROVED", runId: shownRun, actionHash: shownGrant.actionHash, actionId: "act-type", expiresAtMs: seen.binding.expiresAt.getTime() };
      const yes = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload: fields,
        signature: await phoneA.sign(signedApproval.signingInput(fields)!) };
      const decide = (...more: [boolean?]) => runWithTenant(tenantId, () => transaction((tx) =>
        commitPairedDecision(tx, phoneA.phone, shownGrant.approvalId, "APPROVED", yes, ...more)));
      expect(await decide()).toBe(false); // a client that does not say it shows the text
      expect(await decide(true)).toBe(true);
      expect(await probe(shownGrant.approvalId)).toEqual(expect.any(Date));
      expect(await probe(shownGrant.approvalId, { ...account, userId: randomUUID() })).toBe("not reached"); // another person
      for (const over of [{ value: "private words\n\u200b" }, { app: "com.apple.Mail" }, { op: "key", value: "return" }, { v: 1 }]) {
        await setInput({ ...typed, ...over }); // other contents than the approved ones
        expect(await probe(shownGrant.approvalId), JSON.stringify(over)).toBeNull();
        expect(await release(), JSON.stringify(over)).toBeNull();
      }
      await setInput(click); // a grant that shows a text serves no click
      expect(await probe(shownGrant.approvalId)).toBeNull();
      await setInput(typed);
      await hide(shownGrant.approvalId, true);
      expect(await probe(shownGrant.approvalId)).toBeNull(); // withdrawn
      await hide(shownGrant.approvalId, false);
      const age = (at: Date) => db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`UPDATE paired_approvals SET expires_at = ${at} WHERE approval_id = ${shownGrant.approvalId}`;
      });
      await age(new Date(Date.now() - 1_000));
      expect(await probe(shownGrant.approvalId)).toBeNull(); // old
      await age(seen.binding.expiresAt);
      expect(await probe(shownGrant.approvalId)).toEqual(expect.any(Date));
      expect(await consumedAt()).toEqual([]);
      // The private text is in the signed review only.
      const logged = JSON.stringify([await db.activityLog.findMany({ where: { tenantId } }), await db.approval.findMany({ where: { tenantId } }),
        await db.pairedOutbox.findMany({ where: { tenantId } })]);
      for (const word of ["private words", "Private title"]) expect(logged).not.toContain(word);
      await hide(shownGrant.approvalId, true);
      for (const id of [grantA.approvalId, grantB.approvalId, clickId]) await hide(id, false);
      await setInput(click);
      // Revoked after the early check: the consuming transaction looks again.
      await hide(clickId, true);
      expect(await consumeAs(grantA.approvalId)).toBeNull();
      await hide(clickId, false);
      // Two effects under one click approval. This one waits for the approval's lock; meanwhile the other one, dispatched
      // LATER by its time stamp, gets its grant consumed. Whoever holds the lock first wins, not the earlier stamp.
      const twin = { assignment: randomUUID(), effect: randomUUID(), step: randomUUID(), approval: "p16_" + randomUUID() };
      const free = { now: () => {} };
      const locked = { now: () => {} };
      const isLocked = new Promise<void>((done) => { locked.now = done; });
      const holder = runWithTenant(tenantId, () => transaction(async (tx) => {
        await tx.$queryRaw`SELECT approval_id FROM paired_approvals WHERE approval_id = ${clickId} FOR UPDATE`;
        locked.now();
        await new Promise<void>((done) => { free.now = done; });
      }));
      await isLocked;
      let answered = false;
      const waiting = consumeAs(grantA.approvalId).finally(() => { answered = true; });
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`INSERT INTO run_steps SELECT (jsonb_populate_record(s, jsonb_build_object(
          'id', ${twin.step}::text, 'step_index', 99, 'status', 'COMPLETED'))).* FROM run_steps s WHERE s.id = ${stepId}`;
        await tx.$executeRaw`INSERT INTO execution_assignments SELECT (jsonb_populate_record(a, jsonb_build_object(
          'id', ${twin.assignment}::text, 'step_id', ${twin.step}::text, 'ended', true))).* FROM execution_assignments a
          WHERE a.id = ${assignmentId}::uuid`;
        await tx.$executeRaw`INSERT INTO execution_effects SELECT (jsonb_populate_record(e, jsonb_build_object(
          'id', ${twin.effect}::text, 'assignment_id', ${twin.assignment}::text,
          'dispatched_at', e.dispatched_at + interval '1 hour'))).* FROM execution_effects e WHERE e.id = ${dispatched.effectId}::uuid`;
        await tx.$executeRaw`INSERT INTO approvals SELECT (jsonb_populate_record(a, jsonb_build_object(
          'id', ${twin.approval}::text, 'nonce', ${randomUUID()}::text, 'consumed_at', now()))).* FROM approvals a WHERE a.id = ${grantA.approvalId}`;
        await tx.$executeRaw`INSERT INTO paired_approvals SELECT (jsonb_populate_record(b, jsonb_build_object(
          'approval_id', ${twin.approval}::text, 'local_task_id', ${twin.assignment}::text, 'local_action_id', 'act-twin'))).*
          FROM paired_approvals b WHERE b.approval_id = ${grantA.approvalId}`;
      });
      await new Promise((done) => setTimeout(done, 500));
      expect(answered).toBe(false);
      free.now();
      await holder;
      expect(await waiting).toBeNull();
      expect(await effectReviewed(transaction, account, host.computerId, dispatched.effectId, click)).toBe(false);
      expect(await consumedAt()).toEqual([]);
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`DELETE FROM paired_approvals WHERE approval_id = ${twin.approval}`;
        await tx.$executeRaw`DELETE FROM approvals WHERE id = ${twin.approval}`;
        await tx.$executeRaw`DELETE FROM execution_effects WHERE id = ${twin.effect}::uuid`;
        await tx.$executeRaw`DELETE FROM execution_assignments WHERE id = ${twin.assignment}::uuid`;
        await tx.$executeRaw`DELETE FROM run_steps WHERE id = ${twin.step}`;
      });

      // With a synthetic dispatch key the released work is signed, naming the grant.
      const dk = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      vi.stubEnv("EXECUTOR_DISPATCH_KEY", Buffer.from(await crypto.subtle.exportKey("pkcs8", dk.privateKey)).toString("base64url"));
      vi.stubEnv("EXECUTOR_DISPATCH_KID", "test-1");

      // EK4-04: work that is taken back (its owner lost the seat) against a yes that is used in the same moment.
      const takeBack = (who = account) => x.takeBackEffect(who, dispatched.effectId, assignmentId);
      const state = async () => (await x.readSettlement(account, dispatched.effectId))?.status;
      const waitsForLock = () => vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (!n) throw new Error("nobody waits");
      }, { timeout: 4_000, interval: 20 });
      const asBefore = () => db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`DELETE FROM execution_grant_consumptions WHERE effect_id = ${dispatched.effectId}::uuid`;
        await tx.approval.updateMany({ where: { id: { in: [grantA.approvalId, grantB.approvalId] } }, data: { consumedAt: null } });
        await tx.executionEffect.update({ where: { id: dispatched.effectId }, data: { settledAt: null, outcome: null, resultHash: null } });
        await tx.executionAssignment.update({ where: { id: assignmentId }, data: { ended: false, endedReason: null, expiresAt: new Date(Date.now() + 120_000) } });
      });
      // Not provable, or not theirs: nothing is taken back.
      vi.stubEnv("EXECUTION_GRANTS", "false");
      expect(await takeBack()).toBe(false);
      vi.stubEnv("EXECUTION_GRANTS", "true");
      expect(await takeBack({ ...account, userId: randomUUID() })).toBe(false);
      expect(await takeBack({ ...account, tenantId: randomUUID() })).toBe(false);
      expect(await state()).toBe("unknown");
      // Taken back first: the yes that comes while it looks waits, and then uses nothing.
      let late: ReturnType<typeof consumeAs> | undefined;
      held = async () => { late = consumeAs(grantA.approvalId); await waitsForLock(); };
      expect(await takeBack()).toBe(true);
      expect(await late).toBeNull();
      expect(await release()).toBeNull();
      expect(await settle()).toBeNull();
      expect([await state(), await consumptions(), await consumedAt()]).toEqual(["abandoned", [], []]);
      expect(await db.executionAssignment.findUniqueOrThrow({ where: { id: assignmentId } })).toMatchObject({ ended: true, endedReason: "settled" });
      expect(await takeBack()).toBe(false); // once
      await asBefore();
      // The yes first, not yet committed: taking back waits for it, and then takes nothing.
      let taking: Promise<boolean> | undefined;
      held = async () => { taking = takeBack(); await waitsForLock(); };
      expect(await consumeAs(grantA.approvalId)).toEqual(expect.any(Date));
      expect(await taking).toBe(false);
      expect([await state(), await consumptions()]).toEqual(["unknown", [grantA.approvalId]]);
      expect((await db.executionAssignment.findUniqueOrThrow({ where: { id: assignmentId } })).ended).toBe(false);
      await asBefore();
      // Nobody waits for anybody: exactly one of the two, whichever it is.
      for (let n = 0; n < 12; n++) {
        const [taken, work] = await Promise.all([
          new Promise((done) => setTimeout(done, n * 4)).then(() => takeBack()), release({ issuedAtMs: Date.now() - 100 - n })]);
        expect([taken, work !== null], `round ${n}`).toEqual(taken ? [true, false] : [false, true]);
        expect([await state(), (await consumptions()).length], `round ${n}`).toEqual(taken ? ["abandoned", 0] : ["unknown", 1]);
        await asBefore();
      }

      // Two phones at once: both work reads and both direct consumes race.
      const [w1, w2, ca, cb] = await Promise.all([release(), release({ issuedAtMs: Date.now() - 5 }), consumeAs(grantA.approvalId), consumeAs(grantB.approvalId)]);
      const winners = await consumedAt();
      expect(winners).toHaveLength(1);
      expect(await consumptions()).toEqual(winners);
      for (const w of [w1, w2]) {
        expect(w).toMatchObject({ effectId: dispatched.effectId, effectHash: dispatched.effectHash, assignmentId,
          computerId: host.computerId, grant: { approvalId: winners[0] } });
        expect(Date.parse(w!.grant!.startBy)).toBeGreaterThan(Date.now());
        // MOB-04 c: startWithinMs is startBy minus the database clock at reply.
        const [{ now }] = await db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
        expect(w!.grant!.startWithinMs).toBeGreaterThan(0);
        expect(w!.grant!.startWithinMs).toBeGreaterThanOrEqual(Date.parse(w!.grant!.startBy) - now.getTime());
      }
      for (const w of [w1!, w2!]) {
        const p = w.proof!;
        expect(p).toMatchObject({ version: 2, alg: "ES256", kid: "test-1", stepDigest: stepDigest(w.step) });
        expect(p.expiresAtMs - p.issuedAtMs).toBe(Math.min(60_000, w.grant!.startWithinMs));
        const claims = { ...w, ...p, grantApprovalId: winners[0], startWithinMs: w.grant!.startWithinMs };
        const signed = (who: typeof account, cl: typeof claims) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, dk.publicKey,
          Buffer.from(p.signature, "base64url"), new TextEncoder().encode(dispatchStatement(who, cl)));
        expect(await signed(account, claims)).toBe(true);
        expect(await signed({ ...account, tenantId: randomUUID() }, claims)).toBe(false);
        for (const over of [{ grantApprovalId: "p16_other" }, { startWithinMs: claims.startWithinMs + 1 }, { effectHash: "0".repeat(64) }])
          expect(await signed(account, { ...claims, ...over })).toBe(false);
      }
      // An invalid configured key issues no proof rather than failing the read.
      vi.stubEnv("EXECUTOR_DISPATCH_KEY", Buffer.from("not-a-key").toString("base64url"));
      expect(await release()).not.toHaveProperty("proof");
      vi.stubEnv("EXECUTOR_DISPATCH_KEY", "");
      const direct = [[grantA.approvalId, ca], [grantB.approvalId, cb]].filter(([, h]) => h !== null);
      expect(direct.length).toBeLessThanOrEqual(1);
      if (direct.length) expect(direct[0][0]).toBe(winners[0]);
      const loser = winners[0] === grantA.approvalId ? grantB.approvalId : grantA.approvalId;
      // The loser can never consume afterwards; a lost reply re-reads the same work.
      expect(await consumeAs(loser)).toBeNull();
      const again = (await release())!;
      expect(again.grant?.approvalId).toBe(winners[0]);
      // The re-read never extends past one lease length after the consumption.
      const stamped = (await db.approval.findUniqueOrThrow({ where: { id: winners[0] } })).consumedAt!;
      expect(Date.parse(again.grant!.startBy)).toBeLessThanOrEqual(stamped.getTime() + 15_000);
      expect(await release({ connectionId: randomUUID() })).toBeNull();
      expect(await release({ signWith: forge })).toBeNull();
      expect(await consumptions()).toEqual(winners);

      // Result record: settles once, bound to the consumed grant's effect.
      const settled = await settle();
      expect(settled).toMatchObject({ status: "settled", outcome: "succeeded", effectId: dispatched.effectId });
      expect(await settle()).toBeNull();
      expect(await gate.resultBound(account, dispatched.effectId, transaction)).toBe(true);
      // The worker believes the result only under that grant.
      const target = { ...account, runId: anchor.id, stepId, attempt };
      const opts = { claimMs: 50, settleMs: 50, pollMs: 10 };
      expect(await runStepOnComputer(target, opts, async () => {})).toMatchObject({ status: "succeeded", adopted: true,
        effectId: dispatched.effectId });
      // An effect that no longer matches its grant (hash changed under it):
      // the result is not believed ("unbound"), never success.
      await db.executionEffect.update({ where: { id: dispatched.effectId }, data: { effectHash: "f".repeat(64) } });
      expect(await gate.resultBound(account, dispatched.effectId, transaction)).toBe(false);
      expect(await runStepOnComputer(target, opts, async () => {})).toMatchObject({ status: "unbound",
        effectId: dispatched.effectId });
      // And a mismatched unsettled effect is neither released nor settleable.
      await db.executionEffect.update({ where: { id: dispatched.effectId },
        data: { settledAt: null, outcome: null, resultHash: null } });
      await db.executionAssignment.update({ where: { id: assignmentId }, data: { ended: false, endedReason: null,
        expiresAt: new Date(Date.now() + 120_000) } });
      expect(await gate.settlementBound(account, dispatched.effectId, host.computerId, transaction)).toBe(false);
      expect(await release()).toBeNull();
      expect(await settle()).toBeNull();
      expect(await consumptions()).toEqual(winners);
      expect(prisma).toBeDefined();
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
