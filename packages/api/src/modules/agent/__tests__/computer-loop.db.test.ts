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
import { computeActionHash, canonicalAction } from "../../approval/exact-action";
import { PrismaClient } from "@prisma/client";
import { signedApproval } from "@braavo/core";
import type { Ticket } from "../computer-step";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL)(
  "consumes a signed computer turn once under the pairing role with a synthetic driver",
  async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
    for (const key of ["PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS", "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS"])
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
    // Synthetic TLS terminator on loopback only. Exercise the actual native
    // header path, including Express proxy trust, with no client-scope injection.
    app.set("trust proxy", "loopback");
    const { capturePairingHandle } = await import("../../device-pairing/handle");
    app.use(capturePairingHandle);
    app.use(express.json());
    app.use("/auth", authRouter);
    app.use(
      "/device-pairing/v1",
      pairingRouter(protocol, (action) => db.$transaction(action)),
    );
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
      await db.user.createMany({
        data: [userId, peer].map((id) => ({
          tenantId,
          id,
          role: "ADMIN" as const,
          email: id + "@example.invalid",
          emailVerifiedAt: new Date(),
          passwordHash,
        })),
      });
      await db.companyMember.createMany({ data: [userId, peer].map((id) => ({ tenantId, companyId, userId: id })) });
      const request = (path: string, handle: string, body?: unknown, actor = userId) =>
        fetch(base + path, {
          method: body ? "POST" : "GET",
          body: JSON.stringify(body),
          headers: {
            "X-Forwarded-For": clientIp,
            "Content-Type": "application/json",
            ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}),
            "X-Forwarded-Proto": "https",
            Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "ADMIN" }, process.env.JWT_SECRET!),
          },
        });

      auth.configurePairingSessions((action) => db.$transaction(action));
      const pair = await (async () => {
        async function session(side: "phone" | "owner") {
          const response = await request("/auth/pairing-session", "", { side, password });
          expect(response.status).toBe(201);
          const { handle: secret } = (await response.json()) as { handle: string };
          // Read the committed identity for the synthetic producer only.
          // No request is assigned a user or pairing scope by the harness.
          const { id: sessionId } = await db.pairingSession.findFirstOrThrow({
            where: { ...account, side },
            select: { id: true },
          });
          return { secret, scope: { ...account, sessionId } };
        }
        const owner = await session("owner");
        const phone = await session("phone");
        const post = (path: string, handle: string, body: unknown) => request("/device-pairing/v1/" + path, handle, body);
        expect((await post("issue", phone.secret, {})).status).toBe(403);
        const issued = await post("issue", owner.secret, {});
        expect(issued.status).toBe(200);
        const { qrText } = (await issued.json()) as { qrText: string };
        const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
        const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
        const sign = async (message: string) =>
          Buffer.from(
            await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(message)),
          ).toString("base64url");
        const binding = { deviceId: randomUUID(), keyId: randomUUID() };
        const intent = await post("delegation/begin", phone.secret, { ...binding, publicKey, qrText });
        expect(intent.status).toBe(200);
        const { intentId } = (await intent.json()) as { intentId: string };
        expect(
          (
            await post("delegation/prove", phone.secret, {
              intentId,
              signature: await sign(possessionInput(intentId, challengeHash, { ...binding, publicKey })),
            })
          ).status,
        ).toBe(200);
        expect((await post("delegation/review", owner.secret, { challengeHash })).status).toBe(200);
        const decision = { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey) };
        // Fresh purpose-bound reauthentication belongs to the auth authority.
        expect((await post("delegation/decide", owner.secret, decision)).status).toBe(403);
        const decide = (body: unknown, handle = owner.secret) => post("delegation/decide", handle, body);
        const confirmed = { ...decision, password };
        const status = (handle = owner.secret) => post("delegation/status", handle, { intentId, challengeHash });
        expect((await decide(confirmed, phone.secret)).status).toBe(403);
        const accepted = await decide(confirmed);
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toEqual({ decision: "APPROVE", validUntil: expect.any(Number) });
        expect(
          (
            await post("enroll", phone.secret, {
              ...binding,
              confirmed: true,
              qrText,
              signature: await sign(enrollmentInput(owner.scope, challengeHash, binding)),
            })
          ).status,
        ).toBe(200);
        expect((await status(phone.secret)).status).toBe(403);
        return { owner: owner.scope, phone: phone.scope, publicKey, sign };
      })();
      const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const { createRedisRegistryStore } = await import("../../relay/registry-store");
      const { reserveComputer, reportComputer } = await import("../../run/execution-assignment");
      const { pairedOutbox, readPairedReview, commitPairedDecision } = await import("../../../lib/paired-outbox");
      const { superviseComputerLoop } = await import("../computer-loop");
      const { computerAction } = await import("../computer-step");
      const transaction: AuthorityTransaction = (work) =>
        pairing.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          return work(tx);
        });
      const source = pairedOutbox(transaction);
      const relaySessionId = randomUUID();
      await createRedisRegistryStore(redis as never).save(
        {
          ...account,
          sessionId: relaySessionId,
          surface: "desktop",
          status: "active",
          createdAt: new Date().toISOString(),
          sequence: { events: 0, commands: 0 },
        },
        "create",
      );
      const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, account, companyId));
      const data = { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId };
      const anchor = await db.$transaction(async (tx) => {
        await joinWorkSession(tx, account, companyId, sessionId);
        return tx.run.create({ data: { ...data, trigger: "manual", status: "PENDING" } });
      });
      await db.run.update({ where: { id: anchor.id }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const { id: stepId } = await db.runStep.create({
        data: {
          runId: anchor.id,
          stepIndex: 0,
          name: "fixture",
          reasoning: "test",
          status: "RUNNING",
          startedAt: attempt,
        },
      });
      const revision = Number((await db.workSession.findUniqueOrThrow({ where: { id: sessionId } })).revision);
      const host = { ...account, computerId: randomUUID(), connectionId: randomUUID() };
      const assignmentId = (await reserveComputer({ ...account, sessionId, revision, runId: anchor.id, stepId, attempt }, host))!;
      expect(await reportComputer(host, assignmentId, 1, "running")).toBe(true);
      const target = {
        ...host,
        bundleId: "org.example",
        windowId: 2,
        sessionId,
        runId: anchor.id,
        stepId,
        attemptMs: attempt.getTime(),
        assignmentId,
        relaySessionId,
        computerSessionId: randomUUID(),
      };
      let turn = 0;
      const dispatch = vi.fn(async (ticket: Ticket) => ({
        applied: true,
        approvalId: ticket.approvalId,
        actionHash: ticket.original.actionHash,
      }));
      let controller = new AbortController();
      let sequence = 1;
      let mode = "approve";
      const driver = {
        get signal() {
          return controller.signal;
        },
        target: async () => target,
        dispatch,
        async verifyLocal(ticket: Ticket) {
          if (mode === "end") expect(await reportComputer(host, assignmentId, ++sequence, "end")).toBe(true);
          return mode === "missing"
            ? null
            : {
                approvalId: mode === "stale" ? randomUUID() : ticket.approvalId,
                actionHash: ticket.original.actionHash,
                connectionId: target.connectionId,
                confirmed: true as const,
              };
        },
        async next() {
          expect(await reportComputer(host, assignmentId, ++sequence, "running")).toBe(true);
          const now = Date.now();
          const runId = mode === "review" ? "pr16_" + randomUUID() : randomUUID();
          await db.run.create({
            data: { ...data, id: runId, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", deadline: new Date(now + 30000) },
          });
          const preview = {
            op: "click",
            relaySessionId,
            localTaskId: assignmentId,
            localActionId: randomUUID(),
            computerSessionId: target.computerSessionId,
            bundleId: "org.example",
            windowId: mode === "window" ? 3 : 2,
            revision: ++turn,
            assignment: {
              computerId: host.computerId,
              connectionId: host.connectionId,
              sessionId,
              runId: anchor.id,
              stepId,
              attemptMs: attempt.getTime(),
              revision,
            },
            pngSha256: "a".repeat(64),
            pointsWidth: 200,
            pointsHeight: 100,
            x: 8,
            y: 1,
            capturedAtMs: now,
            expiresAtMs: now + 59000,
          };
          const original = {
            tenantId,
            runId,
            companyId,
            pipelineId,
            recipientUserId: userId,
            surface: "desktop" as const,
            relaySessionId,
            localTaskId: assignmentId,
            localActionId: preview.localActionId,
            publicKey: pair.publicKey,
            ownerSessionId: pair.owner.sessionId,
            phoneSessionId: pair.phone.sessionId,
            actionHash: computeActionHash(computerAction(tenantId, runId, preview)),
          };
          return { original, preview };
        },
        async wait({ approvalId, original, step }: Ticket) {
          const review = await transaction(async (tx) => {
            const row = await source.lock(tx, pair.owner, { side: "owner", relaySessionId, localActionId: step.localActionId });
            expect(await source.claimAndEnqueue(tx, row!, { kind: "approval", id: approvalId })).toBe(true);
            return readPairedReview(tx, pair.phone, approvalId);
          });
          const { deviceId, keyId, nonce, binding } = review!;
          const decision = mode === "reject" ? "REJECTED" : "APPROVED";
          const payload = {
            ...pair.owner,
            deviceId,
            keyId,
            nonce,
            approvalId,
            decision,
            runId: original.runId,
            actionHash: original.actionHash,
            actionId: original.localActionId,
            expiresAtMs: binding.expiresAt.getTime(),
          };
          const signature = await pair.sign(signedApproval.signingInput(payload)!);
          expect(
            await transaction((tx) =>
              commitPairedDecision(tx, pair.phone, approvalId, decision, {
                protocol: "braavo.signed-approval",
                version: 1,
                algorithm: "ES256",
                payload,
                signature,
              }, true),
            ),
          ).toBe(true);
          if (mode === "stop") controller.abort();
          if (mode === "race") {
            const spend = (connection: string, body = canonicalAction(review!.action)) =>
              transaction(
                async (tx) =>
                  (
                    await tx.$queryRaw<{ ok: boolean }[]>`SELECT public.consume_computer_click(${tenantId},${userId},${approvalId},
            ${body},${host.computerId}::uuid,${connection}::uuid) IS NOT NULL AS ok`
                  )[0].ok,
              );
            expect(await spend(randomUUID())).toBe(false);
            expect(await spend(host.connectionId, canonicalAction(computerAction(tenantId, original.runId, { ...step, x: 9 })))).toBe(
              false,
            );
            expect((await Promise.all([spend(host.connectionId), spend(host.connectionId)])).sort()).toEqual([false, true]);
          }
        },
      };
      const run = () => runWithTenant(tenantId, () => superviseComputerLoop(transaction, driver, 2));
      expect(await run()).toEqual({ applied: 2, outcome: "limit" });
      for (mode of ["review", "window", "missing", "stale", "reject", "race", "stop", "end"]) {
        controller = new AbortController();
        expect(await run()).toEqual({ applied: 0, outcome: "denied" });
      }
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(await db.approval.count({ where: { tenantId, consumedAt: { not: null } } })).toBe(3);
    } finally {
      server.close();
      await db.approval.deleteMany({ where: { tenantId } });
      await dropTenants(db, [tenantId]);
      await Promise.all([pairing.$disconnect(), db.$disconnect(), prisma.$disconnect()]);
      redis.disconnect();
      vi.unstubAllEnvs();
    }
  },
  90000,
);
