import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { signedApproval } from "@braavo/core";
import { PrismaClient, type Prisma } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";
import { enrollmentInput } from "../../device-pairing/contract";
import { fingerprint, possessionInput } from "../../device-pairing/delegation-contract";
import { redisFrameStore } from "../../agent/approval-frame-store";
import type { Asker, Proposed } from "../computer-proposal";

bindEnvToTestDb();

// BRA-455 BIL-02: an agent asks for an action on its owner's computer, from end to end. The real
// pipeline step runs with a synthetic model that calls the real tool; the phone is synthetic
// but reads its real outbox and signs really; the computer talks to the real executor router
// over HTTP and is one of two: a small executor written here from executor-contract.md, and,
// where DESKTOP_TEST_BINARY names the compiled test program of the desktop repo, the real
// desktop client on its stand-in driver. No input is ever sent to this machine.
const model = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", async original => ({ ...await original<typeof import("../../agent/claude")>(),
  runAgentLoop: (...a: unknown[]) => model(...a) }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
const spent = vi.hoisted(() => ({ then: undefined as (() => Promise<void>) | undefined }));
// What happens between the moment a yes is spent and the moment the work would be handed out.
vi.mock("../execution-grant", async original => {
  const real = await original<typeof import("../execution-grant")>();
  return { ...real, consumeExecutionGrant: async (...a: Parameters<typeof real.consumeExecutionGrant>) => {
    const horizon = await real.consumeExecutionGrant(...a);
    if (horizon) await spent.then?.();
    return horizon;
  } };
});
vi.mock("../handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const desktop = process.env.DESKTOP_TEST_BINARY;
const ready = hasTestDb && process.env.TEST_PAIRING_DATABASE_URL && process.env.TEST_REDIS_URL;
const app = "com.apple.Notes";
const step = { name: "write", agentRole: "worker", order: 0 };
const window = "Shopping list";
// A synthetic picture, never a capture: 16 by 12 blocks for a window of 64 by 48 points.
const paint = (shade: number) => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const [length, crc] = [data.length, crc32(body)].map(n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; });
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.from([0, 0, 0, 16, 0, 0, 0, 12, 8, 0, 0, 0, 0]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc(17 * 12, shade))), chunk("IEND", Buffer.alloc(0))]);
};
const png = paint(0x80);
const picture = { computerSessionId: "control-1", windowId: 3, windowTitle: window, revision: 281_474_976_710_001,
  pngSha256: createHash("sha256").update(png).digest("hex"), pointsWidth: 64, pointsHeight: 48, ageMs: 5 };
const actions = {
  click: { action: "click", app, x: 3, y: 4 },
  type: { action: "type", app, text: "Merhaba dünya\r\n\t​son" },
  key: { action: "key", app, keys: "cmd+s" },
  scroll: { action: "scroll", app, x: 3, y: 4, dx: 0, dy: -120 },
} satisfies Record<string, Proposed>;
type Op = keyof typeof actions;
type Result = { status: string; message: string };

describe.skipIf(!ready)("an agent asks for actions on its owner's computer", () => {
  const db = makeClient();
  const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL,
    transactionOptions: { maxWait: 20_000, timeout: 30_000 } });
  let server: Server;
  let url: string;
  let ip: string;
  let token: string;
  let seed: Awaited<ReturnType<typeof seedTenant>>;
  let account: { tenantId: string; userId: string };
  let agentId: string;
  let sessionId: string;
  let owner: { handle: string; scope: { tenantId: string; userId: string; sessionId: string } };
  let phone: typeof owner;
  let sign: (message: string) => Promise<string>;
  let named: Record<string, string>; // the one phone, as the computer names it
  let publicKey: string;
  let run: typeof import("../../../lib/tenant-context").runWithTenant;
  const transaction: AuthorityTransaction = work => pairing.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('app.tenant_id', ${seed.tenantId}, true)`;
    return work(tx);
  });
  const until = <T>(f: () => Promise<T | null | undefined | false>, timeout = 40_000) => vi.waitFor(async () => {
    const v = await f();
    if (!v) throw new Error("not yet");
    return v;
  }, { timeout, interval: 100 });

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
      "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS", "COMPUTER_ACTIONS", "APPROVAL_FRAMES"]) vi.stubEnv(key, "true");
    vi.stubEnv("EXECUTOR_POLL_MS", "100");
    vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000");
    const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    vi.stubEnv("EXECUTOR_DISPATCH_KEY", Buffer.from(await crypto.subtle.exportKey("pkcs8", key.privateKey)).toString("base64url"));
    vi.stubEnv("EXECUTOR_DISPATCH_KID", "whole-path");
    publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");

    seed = await seedTenant(db, "bil02p");
    const { errorHandler } = await import("../../../middleware/error");
    const { hashPassword } = await import("../../auth/password-hash");
    const auth = await import("../../auth/pairing-sessions");
    const { authRouter } = await import("../../auth/auth.router");
    const { pairingRouter } = await import("../../device-pairing/router");
    const { capturePairingHandle } = await import("../../device-pairing/handle");
    const { executorRouter } = await import("../executor.router");
    const { pipelineRouter } = await import("../../pipeline/router");
    const web = express();
    web.set("trust proxy", "loopback");
    web.use(capturePairingHandle);
    web.use(express.json());
    web.use("/auth", authRouter);
    web.use("/device-pairing/v1", pairingRouter(protocol, action => db.$transaction(action)));
    web.use("/executor/v1", executorRouter());
    web.use("/pipelines", pipelineRouter);
    const { approvalFrameRouter, liveAssignment } = await import("../../agent/approval-frame-router");
    const frames = { transaction, store: redisFrameStore((await import("../../../lib/redis")).redis as never), liveAssignment,
      readReview: (await import("../../../lib/paired-outbox")).readPairedReview, clock: (await import("../../approval/grant-clock")).grantClockIn };
    web.use("/approval-frames/v1", approvalFrameRouter(() => frames));
    web.use(errorHandler);
    server = web.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    ip = `2001:db8::${seed.tenantId.slice(0, 8).replace(/(.{4})/, "$1:")}`;

    const password = randomUUID();
    account = { tenantId: seed.tenantId, userId: randomUUID() };
    await db.user.create({ data: { tenantId: seed.tenantId, id: account.userId, role: "ADMIN", email: account.userId + "@example.invalid",
      emailVerifiedAt: new Date(), passwordHash: await hashPassword(password, 4) } });
    await db.companyMember.create({ data: { ...account, companyId: seed.companyId } });
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "W", role: "worker", systemPrompt: "s", tools: [],
      autonomy: "AUTONOMOUS" } });
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [step] } });
    token = jwt.sign({ ...account, role: "ADMIN" }, process.env.JWT_SECRET!);

    // One phone, paired through the real routes (G16).
    auth.configurePairingSessions(action => db.$transaction(action));
    const pair = async (path: string, handle: string, body: unknown, want = 200) => {
      const r = await http("POST", path, body, handle);
      expect(r.status, path).toBe(want);
      return r.body as Record<string, string>;
    };
    const session = async (side: "phone" | "owner") => {
      const { handle } = await pair("/auth/pairing-session", "", { side, password }, 201);
      const { id } = await db.pairingSession.findFirstOrThrow({ where: { ...account, side }, select: { id: true } });
      return { handle, scope: { ...account, sessionId: id } };
    };
    owner = await session("owner");
    phone = await session("phone");
    const { qrText } = await pair("/device-pairing/v1/issue", owner.handle, {});
    const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
    const phoneKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const phonePublic = Buffer.from(await crypto.subtle.exportKey("raw", phoneKey.publicKey)).toString("hex");
    sign = async message => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, phoneKey.privateKey,
      new TextEncoder().encode(message))).toString("base64url");
    const device = { deviceId: randomUUID(), keyId: randomUUID() };
    const { intentId } = await pair("/device-pairing/v1/delegation/begin", phone.handle, { ...device, publicKey: phonePublic, qrText });
    await pair("/device-pairing/v1/delegation/prove", phone.handle, { intentId,
      signature: await sign(possessionInput(intentId, challengeHash, { ...device, publicKey: phonePublic })) });
    await pair("/device-pairing/v1/delegation/review", owner.handle, { challengeHash });
    await pair("/device-pairing/v1/delegation/decide", owner.handle, { intentId, decision: "APPROVE", fingerprint: fingerprint(phonePublic), password });
    await pair("/device-pairing/v1/enroll", phone.handle, { ...device, confirmed: true, qrText,
      signature: await sign(enrollmentInput(owner.scope, challengeHash, device)) });

    const { redis } = await import("../../../lib/redis");
    const { createRedisRegistryStore } = await import("../../relay/registry-store");
    (await import("../../../lib/device-credential-store")).configureCredentialExecutor(transaction);
    const relaySessionId = randomUUID();
    await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
      status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");
    named = { relaySessionId, ...device, challengeHash };
    run = (await import("../../../lib/tenant-context")).runWithTenant;
    const { changeWorkSession } = await import("../../../lib/work-session");
    ({ sessionId } = await db.$transaction(tx => changeWorkSession(tx, account, seed.companyId)));
    // The person allows it, through the route.
    expect((await http("PUT", `/pipelines/${seed.pipelineId}/computer-scope`, { step: "write", scope: { apps: [app], window } })).status).toBe(200);
  }, 120_000);

  const http = async (method: string, path: string, body?: unknown, handle?: string, as = token) => {
    const response = await fetch(url + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { Authorization: `Bearer ${as}`,
      "X-Forwarded-Proto": "https", "X-Forwarded-For": ip, "Content-Type": "application/json",
      ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}) } });
    const text = await response.text();
    return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : null };
  };

  const frame = (approvalId: string) => http("POST", `/approval-frames/v1/${approvalId}/frame`, {}, phone.handle);
  const deposit = (approvalId: string, bytes = png) => http("POST", "/approval-frames/v1/deposit",
    { approvalId, mediaType: "image/png", redacted: true, pngBase64: bytes.toString("base64") }, owner.handle);
  const stops: (() => void | Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
    model.mockReset();
    vi.stubEnv("COMPUTER_ACTIONS", "true");
    // Whatever a failed case left behind must not keep the next one out.
    await db.run.updateMany({ where: { tenantId: seed.tenantId, status: "RUNNING" }, data: { status: "CANCELLED", completedAt: new Date() } });
  }, 60_000);
  afterAll(async () => {
    server?.close();
    if (seed) {
      await db.approval.deleteMany({ where: { tenantId: seed.tenantId } });
      await dropTenants(db, [seed.tenantId]);
    }
    await Promise.all([pairing.$disconnect(), db.$disconnect()]);
    vi.unstubAllEnvs();
  });

  type Review = { toolName: string; input: Record<string, unknown> & { review?: { value: string } } };
  /** The phone: reads every question in its outbox once, and answers as the person decides. */
  function person(decide: (review: Review, approvalId: string) => "APPROVED" | "REJECTED" | null | Promise<"APPROVED" | "REJECTED" | null>) {
    const seen: Review[] = [];
    const done = new Set<string>();
    let on = true;
    const loop = (async () => {
      const { readPairedReview, commitPairedDecision } = await import("../../../lib/paired-outbox");
      for (; on; await new Promise(r => setTimeout(r, 100))) {
        for (const row of await db.pairedApproval.findMany({ where: { tenantId: seed.tenantId, revokedAt: null, approval: { status: "PENDING" } } })) {
          if (done.has(row.approvalId)) continue;
          const review = await run(seed.tenantId, () => transaction(tx => readPairedReview(tx, phone.scope, row.approvalId)));
          if (!review) continue;
          done.add(row.approvalId);
          const action = review.action as unknown as Review;
          seen.push(action);
          const decision = await decide(action, row.approvalId);
          if (!decision) continue;
          const payload = { ...owner.scope, deviceId: review.deviceId, keyId: review.keyId, nonce: review.nonce, approvalId: row.approvalId,
            decision, runId: row.runId, actionHash: row.actionHash, actionId: row.localActionId, expiresAtMs: review.binding.expiresAt.getTime() };
          const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload, signature: await sign(signedApproval.signingInput(payload)!) };
          expect(await run(seed.tenantId, () => transaction(tx => commitPairedDecision(tx, phone.scope, row.approvalId, decision, envelope, true)))).toBe(true);
        }
      }
    })();
    stops.push(async () => { on = false; await loop; });
    return seen;
  }

  /** The computer: the contract's duties for every offer, one after the other. What it does is only counted. */
  let me: { computerId: string; keyId: string } | undefined;
  let signed: <T extends object>(b: T, text: (b: T & { issuedAtMs: number }) => string) => Promise<T & { issuedAtMs: number; signature: string }>;
  async function enroll() {
    const { computerIdFor, statement } = await import("../executor-contract");
    const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const raw = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
    signed = async (b, text) => {
      const body = { ...b, issuedAtMs: Date.now() };
      return { ...body, signature: Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey,
        new TextEncoder().encode(text(body)))).toString("base64url") };
    };
    me = { computerId: computerIdFor(account, raw), keyId: "contract" };
    expect((await http("POST", "/executor/v1/enroll", await signed({ ...me, publicKey: raw }, b => statement.enroll(account, b)))).status).toBe(201);
  }
  async function computer(over: { preview?: object; title?: string; settle?: boolean; keepPicture?: boolean; background?: true } = {}) {
    if (!me) await enroll();
    const { dispatchStatement, statement, verifyStatement } = await import("../executor-contract");
    const did: Record<string, unknown>[] = [];
    let on = true;
    const handled = new Set<string>();
    const act = async (offer: { runId: string; stepId: string; attempt: string; about: { effect: { op: Op | "look" } } }) => {
      const host = { ...me!, connectionId: randomUUID() };
      const { about, attempt, ...rest } = offer;
      const claim = await http("POST", "/executor/v1/claims", { runId: offer.runId, stepId: offer.stepId,
        ...await signed(host, b => statement.claim({ ...account, ...rest, attempt: new Date(attempt) } as never, b)) });
      if (claim.status !== 201) return;
      const { assignmentId } = claim.body as { assignmentId: string };
      let sequence = 0;
      const beat = async () => (await http("POST", "/executor/v1/reports", await signed({ ...host, assignmentId, sequence: ++sequence,
        event: "running" }, b => statement.report(account, b)))).status === 200;
      let alive = await beat();
      const requestId = randomUUID();
      let asked = false;
      for (let n = 1; on && alive; n++) {
        await new Promise(r => setTimeout(r, 100));
        if (n % 10 === 0) alive = await beat();
        const path = `/executor/v1/assignments/${assignmentId}`;
        if (about.effect.op === "look") {
          // Only the picture is the computer's; the point and the app are the agent's.
          if (!asked) {
            const r = await http("POST", path + "/click", { ...named, requestId, preview: { ...picture, ...over.preview } }, owner.handle);
            asked = r.status === 201;
            // The phone may take its question a moment later: until then the picture is refused. Decided: no picture any more.
            if (asked && !over.keepPicture) await until(async () => (await deposit(r.body.approvalId)).status === 201 ||
              (await db.approval.count({ where: { tenantId: seed.tenantId, id: r.body.approvalId, status: "PENDING" } })) === 0);
          }
          continue;
        }
        const target = { appName: "Notes", windowId: 3, windowTitle: over.title ?? window,
          field: about.effect.op === "scroll" ? null : { role: "text area", label: "Note" }, ...(over.background ? { background: true } : {}) };
        if (!asked) asked = (await http("POST", path + "/grant", { surface: "desktop", ...named, requestId,
          ...(about.effect.op === "click" ? {} : { target }) }, owner.handle)).status === 201;
        const { issuedAtMs, ...query } = await signed(host, b => statement.fetch(account, { ...b, assignmentId }));
        const work = await http("GET", path + "/effect?" + new URLSearchParams({ ...query, issuedAtMs: String(issuedAtMs) } as never));
        if (work.status !== 200) continue;
        const { proof, grant, step: s } = work.body;
        expect(await verifyStatement(publicKey, proof.signature, dispatchStatement(account, { ...work.body, ...proof,
          grantApprovalId: grant.approvalId, startWithinMs: grant.startWithinMs }))).toBe(true);
        did.push(s.input);
        if (over.settle === false) return;
        expect((await http("POST", "/executor/v1/settlements", await signed({ ...host, effectId: work.body.effectId as string,
          outcome: "succeeded" as const, resultHash: "a".repeat(64) }, b => statement.settle(account, { ...b, assignmentId, effectHash: work.body.effectHash })))).status).toBe(200);
        return;
      }
    };
    const loop = (async () => {
      for (; on; await new Promise(r => setTimeout(r, 100))) {
        const offers = ((await http("GET", "/executor/v1/offers")).body?.offers ?? []) as Parameters<typeof act>[0][];
        for (const o of offers) if (!handled.has(o.stepId)) { handled.add(o.stepId); await act(o); }
      }
    })();
    stops.push(async () => { on = false; await loop; });
    return did;
  }

  const startRun = async () => {
    const { joinWorkSession } = await import("../../../lib/work-session");
    const { id } = await db.$transaction(async tx => {
      await joinWorkSession(tx, account, seed.companyId, sessionId);
      return tx.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: account.userId,
        pipelineId: seed.pipelineId, trigger: "manual", status: "PENDING" } });
    });
    await db.run.update({ where: { id }, data: { status: "RUNNING" } });
    return id;
  };
  type Loop = { extraTools?: Map<string, unknown>; govContext: Record<string, unknown> };
  /** The step of the agent: the synthetic model asks for these, one after the other, and then ends its turn. */
  async function agentAsks(asks: unknown[], between: (results: Result[]) => Promise<void> | void = () => {}) {
    const { executeStep } = await import("../../pipeline/executor");
    const { executeTool } = await import("../../agent/tool-executor");
    const results: Result[] = [];
    let offered: string[] = [];
    model.mockImplementation(async (p: Loop) => {
      offered = [...(p.extraTools?.keys() ?? [])];
      const calls = [];
      for (const [n, input] of asks.entries()) {
        const r = await executeTool("computer_action", input, { ...p.govContext, ...(p.extraTools ? { extraTools: p.extraTools } : {}) } as never);
        results.push(r.output as Result ?? { status: "error", message: String(r.error) });
        calls.push({ id: `c${n}`, name: "computer_action", input, output: r.output, durationMs: r.durationMs,
          ...(r.error ? { error: r.error } : {}), ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}) });
        await between(results);
      }
      return { finalContent: "went on: " + results.map(r => r.status).join(","), turns: [{ content: "asking", inputTokens: 1, outputTokens: 1,
        costUsd: 0.01, stopReason: "tool_calls", toolCalls: calls }], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: calls.length };
    });
    const runId = await startRun();
    const ended = run(seed.tenantId, () => executeStep(runId, step, 0, {}));
    return { runId, ended, results, offered: () => offered };
  }
  const proposals = (runId: string) => db.run.findMany({ where: { tenantId: seed.tenantId, id: { startsWith: "pca_" },
    input: { path: ["computerAction", "parentRunId"], equals: runId } }, include: { steps: { orderBy: { stepIndex: "asc" } } }, orderBy: { createdAt: "asc" } });

  it("click, text, key and scroll: each is read and signed on its own, done once, and the agent goes on", async () => {
    const did = await computer();
    let clicked = "";
    // A click is answered only with its picture on the phone.
    const seen = person(async (review, approvalId) => {
      if (review.toolName !== "computer.click.v1") return "APPROVED" as const;
      clicked = approvalId;
      const { frame: f, binding } = (await until(async () => { const r = await frame(approvalId); return r.status === 200 && r; })).body;
      expect(Buffer.from(f.pngBase64, "base64").equals(png)).toBe(true);
      expect(binding).toMatchObject({ approvalId, pngSha256: picture.pngSha256, windowTitle: window, background: false, x: 3, y: 4 });
      return "APPROVED" as const;
    });
    const { runId, ended, results } = await agentAsks([actions.click, actions.type, actions.key, actions.scroll]);
    const r = await ended;
    expect(results.map(x => x.status)).toEqual(["done", "done", "done", "done"]);
    expect([r.status, JSON.stringify(r.output)]).toEqual(["COMPLETED", expect.stringContaining("went on")]);
    expect(did).toMatchObject([{ op: "click", x: 3, y: 4, pngSha256: picture.pngSha256 }, { op: "type", value: actions.type.text },
      { op: "key", value: "cmd+s" }, { op: "scroll", x: 3, y: 4, value: "0,-120" }]);
    // The point on the picture first, then one grant for every effect: five questions.
    expect(seen.map(s => s.toolName)).toEqual(["computer.click.v1", ...Array(4).fill("run.executor.effect.v1")]);
    expect(seen[0].input).toMatchObject({ op: "click", bundleId: app, windowTitle: window, x: 3, y: 4, pngSha256: picture.pngSha256 });
    expect(seen[0].input).not.toHaveProperty("background");
    // Decided: nobody gets the picture again, and a second one is not taken. The decision route
    // (paired-decision-http.test.ts) also removes the bytes; this phone decides past it, so they are still there.
    const { dropFrame, frameKey } = await import("../../agent/approval-frame-store");
    const { redis } = await import("../../../lib/redis");
    const bytes = () => redis.exists(frameKey(seed.tenantId, clicked));
    expect(await bytes()).toBe(1);
    vi.stubEnv("APPROVAL_FRAMES", "false");
    await dropFrame(seed.tenantId, clicked);
    expect(await bytes()).toBe(1);
    vi.stubEnv("APPROVAL_FRAMES", "true");
    await dropFrame(seed.tenantId, clicked);
    expect(await bytes()).toBe(0);
    expect([(await frame(clicked)).status, (await deposit(clicked)).status]).toEqual([404, 404]);
    expect(seen.slice(2).map(s => s.input.review?.value)).toEqual([actions.type.text, "cmd+s", "0,-120"]);
    const runs = await proposals(runId);
    expect(runs.map(x => [x.status, x.ownerUserId, x.steps.map(s => s.status)])).toEqual([
      ["COMPLETED", account.userId, ["COMPLETED", "COMPLETED"]], ...Array(3).fill(["COMPLETED", account.userId, ["COMPLETED"]])]);
    expect(runs.every(x => x.steps.every(s => s.reasoning))).toBe(true);
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId: { in: runs.map(x => x.id) } }, outcome: "succeeded" } })).toBe(4);
    // Logged, without the private text.
    const calls = await db.toolCall.findMany({ where: { runStepId: r.stepId } });
    expect(calls).toHaveLength(4);
    expect(JSON.stringify(calls)).not.toContain("Merhaba");
    const log = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: { startsWith: "computer_action." } } });
    expect(log.map(l => l.action).sort()).toEqual([...Array(4).fill("computer_action.ended"), ...Array(4).fill("computer_action.proposed")]);
    expect(JSON.stringify(log)).not.toContain("Merhaba");
    // No question and no anchor of it is left open.
    expect(await db.run.count({ where: { tenantId: seed.tenantId, id: { startsWith: "pex_" }, completedAt: null } })).toBe(0);
  }, 180_000);

  it("in the background: the phone reads it in the signed review of a click and of a text", async () => {
    await computer({ background: true, preview: { background: true } });
    const seen = person(async (review, approvalId) => {
      if (review.toolName === "computer.click.v1") await until(async () => (await frame(approvalId)).body?.binding.background === true);
      return "APPROVED" as const;
    });
    const { ended, results } = await agentAsks([actions.click, actions.type]);
    await ended;
    expect(results.map(x => x.status)).toEqual(["done", "done"]);
    expect(seen[0].input).toMatchObject({ op: "click", background: true });
    expect(seen[2].input.review).toMatchObject({ op: "type", target: { background: true } });
  }, 180_000);

  it("without the transport of pictures nobody is asked about a click; another picture is not taken", async () => {
    vi.stubEnv("APPROVAL_FRAMES", "false");
    await computer({ keepPicture: true });
    const wrong: number[] = [];
    const seen = person(async (_review, approvalId) => {
      wrong.push((await deposit(approvalId, paint(0x40))).status, (await frame(approvalId)).status);
      wrong.push((await http("POST", "/approval-frames/v1/deposit", { approvalId, mediaType: "image/png", redacted: true, pngBase64: png.toString("base64") }, phone.handle)).status);
      return "REJECTED" as const;
    });
    const { runId, ended, results } = await agentAsks([actions.click]);
    const [p] = await until(async () => { const rows = await proposals(runId); return rows.length ? rows : null; });
    await until(() => db.executionAssignment.findFirst({ where: { runId: p.id, sequence: { gt: 1 } } }));
    expect(seen).toEqual([]);
    vi.stubEnv("APPROVAL_FRAMES", "true");
    await ended;
    expect(results.map(x => x.status)).toEqual(["declined"]);
    expect(wrong).toEqual([404, 404, 404]);
  }, 180_000);

  it("a no is a result: nothing is done, the same question is not asked again, the agent goes on", async () => {
    const did = await computer();
    const seen = person(review => review.input.review?.value === "cmd+s" ? "APPROVED" : "REJECTED");
    const { runId, ended, results } = await agentAsks([actions.type, actions.type, actions.click, actions.key]);
    expect((await ended).status).toBe("COMPLETED");
    expect(results.map(x => x.status)).toEqual(["declined", "declined", "declined", "done"]);
    expect(seen).toHaveLength(3);
    expect(did).toMatchObject([{ op: "key" }]);
    expect((await proposals(runId)).map(x => x.status)).toEqual(["CANCELLED", "CANCELLED", "COMPLETED"]);
  }, 180_000);

  it("Stop in the middle: a yes that comes after it does nothing", async () => {
    const did = await computer();
    let stopped = "";
    person(async () => {
      await db.run.update({ where: { id: stopped }, data: { status: "CANCELLED", state: "CANCELLED", completedAt: new Date() } });
      return "APPROVED" as const;
    });
    const { runId, ended, results } = await agentAsks([actions.type]);
    stopped = runId;
    await ended.catch(() => undefined);
    expect(results.map(x => x.status)).toEqual(["stopped"]);
    await new Promise(r => setTimeout(r, 1_500));
    expect(did).toEqual([]);
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, settledAt: { not: null }, assignment: { runId: { in: (await proposals(runId)).map(x => x.id) } } } })).toBe(0);
    expect((await proposals(runId)).map(x => x.status)).toEqual(["CANCELLED"]);
  }, 180_000);

  it("a text changed after the signature is never done", async () => {
    const did = await computer();
    let changed = "";
    person(async () => {
      const [p] = await proposals(changed);
      const input = p.steps[0].input as Prisma.JsonObject;
      await db.runStep.update({ where: { id: p.steps[0].id }, data: { input: { ...input, value: "rm -rf ~" } } });
      return "APPROVED" as const;
    });
    const { runId, ended, results } = await agentAsks([actions.type]);
    changed = runId;
    // Nobody would end this by itself before its time: the time passes.
    await until(async () => (await db.pairedApproval.count({ where: { tenantId: seed.tenantId, approval: { status: "APPROVED", consumedAt: null } } })) > 0);
    await new Promise(r => setTimeout(r, 2_000));
    expect(did).toEqual([]);
    await db.run.updateMany({ where: { tenantId: seed.tenantId, id: { startsWith: "pca_" }, status: "RUNNING" }, data: { deadline: new Date(Date.now() - 1_000) } });
    expect((await ended).status).toBe("COMPLETED");
    expect(results.map(x => x.status)).toEqual(["stopped"]);
    expect(did).toEqual([]);
  }, 180_000);

  it("another window than the allowed one is not asked about, a picture too small for the point neither", async () => {
    await computer({ title: "Bank", preview: { windowTitle: "Bank" } });
    const seen = person(() => "APPROVED");
    for (const action of [actions.type, actions.click]) {
      const { runId, ended, results } = await agentAsks([action]);
      const [p] = await until(async () => { const rows = await proposals(runId); return rows.length ? rows : null; });
      await until(() => db.executionAssignment.findFirst({ where: { runId: p.id, sequence: { gt: 1 } } }));
      await db.run.update({ where: { id: p.id }, data: { deadline: new Date(Date.now() - 1_000) } });
      await ended;
      expect(results.map(x => x.status)).toEqual(["stopped"]);
    }
    expect(seen).toEqual([]);
  }, 180_000);

  it("handed over and never settled: unknown, and nothing more is asked in that run until it is settled", async () => {
    const did = await computer({ settle: false });
    person(() => "APPROVED");
    const { ended, results } = await agentAsks([actions.key, actions.scroll], async r => {
      if (r.length === 1) expect(r[0].status).toBe("unknown");
    });
    await ended;
    expect(results.map(x => x.status)).toEqual(["unknown", "unknown"]);
    expect(did).toHaveLength(1);
  }, 180_000);

  it.each(["the agent's run is stopped", "the scope is taken back"])("%s while the yes is being spent: nothing is handed out", async why => {
    const did = await computer();
    person(() => "APPROVED");
    const path = `/pipelines/${seed.pipelineId}/computer-scope`;
    let runId = "";
    spent.then = async () => {
      if (why.startsWith("the scope")) expect((await http("PUT", path, { step: "write", scope: null })).status).toBe(200);
      else await db.run.update({ where: { id: runId }, data: { status: "CANCELLED", state: "CANCELLED", completedAt: new Date() } });
    };
    try {
      const asked = await agentAsks([actions.key]);
      runId = asked.runId;
      await asked.ended.catch(() => undefined);
      expect(asked.results.map(x => x.status)).toEqual(["unknown"]);
      expect(did).toEqual([]);
    } finally {
      spent.then = undefined;
      expect((await http("PUT", path, { step: "write", scope: { apps: [app], window } })).status).toBe(200);
    }
  }, 180_000);

  const asker = async (): Promise<Asker> => {
    const runId = await startRun();
    const attempt = new Date();
    const { id: stepId } = await db.runStep.create({ data: { runId, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING", startedAt: attempt } });
    return { ...account, companyId: seed.companyId, pipelineId: seed.pipelineId, runId, stepId, stepIndex: 0, stepName: "write", attempt, agentId };
  };

  it("one proposal makes one step, one action waits at a time, and the scope is the person's own", async () => {
    const { writeProposal } = await import("../computer-proposal");
    const { computerOffers } = await import("../executor-worker");
    if (!me) await enroll();
    const a = await asker();
    const type = actions.type as Proposed;
    const same = await Promise.all([1, 1, 2, 3].map(n => writeProposal(a, type, n)));
    expect(same.filter(r => typeof r === "object")).toHaveLength(1);
    expect(same.filter(r => r === "busy")).toHaveLength(3);
    expect(await proposals(a.runId)).toHaveLength(1);
    expect((await computerOffers(account)).map(o => o.about)).toEqual([{ task: "P-bil02p", step: "write", effect: { app, op: "type" } }]);
    // Another tenant and another member of the same one see and get nothing.
    const other = { tenantId: seed.tenantId, userId: randomUUID() };
    await db.user.create({ data: { ...{ tenantId: other.tenantId, id: other.userId }, role: "ADMIN", email: other.userId + "@example.invalid", emailVerifiedAt: new Date(), passwordHash: "x" } });
    await db.companyMember.create({ data: { ...other, companyId: seed.companyId } });
    for (const actor of [other, { tenantId: randomUUID(), userId: account.userId }]) {
      expect(await computerOffers(actor)).toEqual([]);
      expect(await writeProposal({ ...a, ...actor }, type, 9)).toBe("stopped");
    }
    const [first] = await proposals(a.runId);
    // The end of the step that asked ends it too, and makes room.
    await db.runStep.update({ where: { id: a.stepId }, data: { status: "COMPLETED", completedAt: new Date() } });
    expect(await computerOffers(account)).toEqual([]);
    expect(await writeProposal(a, type, 4)).toBe("stopped");
    const b = await asker();
    expect(await writeProposal(b, type, 1)).toMatchObject({ click: false });
    expect((await db.run.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("CANCELLED");
    await db.run.updateMany({ where: { tenantId: seed.tenantId, status: "RUNNING", id: { startsWith: "pca_" } }, data: { status: "CANCELLED", completedAt: new Date() } });

    const refusals: [Proposed, string][] = [[{ ...type, app: "com.apple.Terminal" } as Proposed, "not_allowed"],
      ...["cmd+space", "ctrl+space", "cmd+alt+escape", "cmd+ctrl+q", "cmd+shift+q", "cmd+alt+shift+q", "launch"].map(keys =>
        [{ action: "key", app, keys }, "invalid"] as [Proposed, string]),
      [{ action: "type", app, text: "a".repeat(20_000) }, "invalid"], [{ action: "type", app, text: "" }, "invalid"],
      [{ action: "type", app, text: "\u001b[A" }, "invalid"], [{ action: "scroll", app, x: 1, y: 1, dx: 0, dy: 0 }, "invalid"]];
    for (const [n, [proposed, why]] of refusals.entries()) expect(await writeProposal(b, proposed, 10 + n), JSON.stringify(proposed)).toBe(why);
    // A run outside a work session, and one of a person whose scope it is not.
    const theirs = jwt.sign({ ...other, role: "ADMIN" }, process.env.JWT_SECRET!);
    const path = `/pipelines/${seed.pipelineId}/computer-scope`;
    expect((await http("PUT", path, { step: "write", scope: { apps: ["com.apple.Terminal"] } }, undefined, theirs)).status).toBe(200);
    const mine = await db.executorCredential.findMany({ where: { ...account, revokedAt: null }, select: { computerId: true } });
    const listed = (await http("GET", path)).body as { computers: { computerId: string }[]; steps: unknown };
    expect(listed.steps).toEqual([{ step: "write", scope: { apps: [app], window } }]);
    expect(listed.computers.map(c => c.computerId).sort()).toEqual(mine.map(c => c.computerId).sort());
    expect((await http("GET", path, undefined, undefined, theirs)).body.computers, "only one's own computers").toEqual([]);
    expect(await writeProposal(b, { ...type, app: "com.apple.Terminal" } as Proposed, 30)).toBe("not_allowed");
    expect((await http("PUT", path, { step: "write", scope: null }, undefined, theirs)).status).toBe(200);
    expect((await http("PUT", path, { step: "nobody", scope: { apps: [app] } })).status).toBe(409);
    expect((await http("PUT", path, { step: "write", scope: { apps: [app], extra: 1 } })).status).toBe(400);
    expect((await http("PUT", path, { step: "write", scope: { apps: [app], computerId: randomUUID() } })).status).toBe(409);
    const second = randomUUID();
    await db.executorCredential.create({ data: { ...account, computerId: second, keyId: "second", publicKey: "04" + "b".repeat(128) } });
    expect((await http("PUT", path, { step: "write", scope: { apps: [app], window } })).status, "several computers and none named").toBe(409);
    await db.executorCredential.updateMany({ where: { ...account, computerId: second }, data: { revokedAt: new Date() } });
    const stranger = jwt.sign({ tenantId: randomUUID(), userId: randomUUID(), role: "ADMIN" }, process.env.JWT_SECRET!);
    expect((await http("PUT", path, { step: "write", scope: { apps: [app] } }, undefined, stranger)).status).toBeGreaterThanOrEqual(401);
    // Taken back: nothing can be asked for, also not by the step that is running.
    expect((await http("PUT", path, { step: "write", scope: null })).status).toBe(200);
    expect(await writeProposal(b, type, 31)).toBe("not_allowed");
    expect((await http("PUT", path, { step: "write", scope: { apps: [app], window } })).status).toBe(200);
  }, 120_000);

  it("a scope taken back or narrowed, or grants off, ends what waits", async () => {
    const { writeProposal } = await import("../computer-proposal");
    const { computerOffers } = await import("../executor-worker");
    if (!me) await enroll();
    const path = `/pipelines/${seed.pipelineId}/computer-scope`;
    const a = await asker();
    expect(await writeProposal(a, actions.type as Proposed, 1)).toMatchObject({ click: false });
    const scopes = [null, { apps: ["com.apple.Terminal"], window }, { apps: [app], window: "Another" }];
    for (const scope of scopes) {
      expect((await http("PUT", path, { step: "write", scope })).status).toBe(200);
      expect(await computerOffers(account), JSON.stringify(scope)).toEqual([]);
    }
    expect((await http("PUT", path, { step: "write", scope: { apps: [app] } })).status).toBe(200);
    expect(await computerOffers(account), "a wider scope ends nothing").toHaveLength(1);
    expect((await http("PUT", path, { step: "write", scope: { apps: [app], window } })).status).toBe(200);
    const { liveProposal } = await import("../proposal-run");
    const [p] = await proposals(a.runId);
    const live = () => run(seed.tenantId, () => db.$transaction(tx => liveProposal(tx, account, p.id)));
    expect(await live()).toMatchObject({ parentRunId: a.runId });
    vi.stubEnv("EXECUTION_GRANTS", "false");
    expect(await live()).toBeNull();
    vi.stubEnv("EXECUTION_GRANTS", "true");
  }, 60_000);

  it("a step started again hears that its earlier action was done, and a paused one is closed", async () => {
    const did = await computer();
    person(() => "APPROVED");
    const { writeProposal } = await import("../computer-proposal");
    const a = await asker();
    const written = await writeProposal(a, actions.key as Proposed, 1);
    if (typeof written === "string") throw new Error(written);
    const [p] = await proposals(a.runId);
    // The process that asked goes away before it closes the action: only the wait runs here.
    const { runStepOnComputer } = await import("../executor-worker");
    expect((await runStepOnComputer({ ...account, runId: written.runId, stepId: written.stepId, attempt: written.attempt })).status).toBe("succeeded");
    await until(() => db.executionEffect.findFirst({ where: { tenantId: seed.tenantId, assignment: { runId: p.id }, settledAt: { not: null } } }));
    expect(did).toHaveLength(1);
    const attempt = new Date();
    await db.runStep.update({ where: { id: a.stepId }, data: { startedAt: attempt } });
    const again = { ...a, attempt };
    expect(await writeProposal(again, actions.key as Proposed, 1)).toBe("earlier");
    expect((await proposals(a.runId)).map(x => [x.status, x.steps[0].reasoning])).toEqual([["COMPLETED", expect.stringContaining("carried out exactly")]]);
    expect(await writeProposal(again, actions.scroll as Proposed, 2)).toMatchObject({ click: false });
    const second = (await proposals(a.runId))[1];
    await db.run.update({ where: { id: second.id }, data: { status: "PAUSED", state: "PAUSED" } });
    expect(await writeProposal(again, actions.key as Proposed, 3)).toMatchObject({ click: false });
    expect((await db.run.findUniqueOrThrow({ where: { id: second.id } })).completedAt).not.toBeNull();
  }, 120_000);

  it("switched off: no tool, no route, no proposal", async () => {
    vi.stubEnv("COMPUTER_ACTIONS", "false");
    const { writeProposal } = await import("../computer-proposal");
    const { ended, offered } = await agentAsks([]);
    expect((await ended).status).toBe("COMPLETED");
    expect(offered()).toEqual([]);
    expect(await writeProposal(await asker(), actions.type as Proposed, 1)).toBe("off");
    expect((await http("GET", `/pipelines/${seed.pipelineId}/computer-scope`)).status).toBe(404);
    expect((await http("POST", `/executor/v1/assignments/${randomUUID()}/click`, {}, owner.handle)).status).toBe(404);
    vi.stubEnv("COMPUTER_ACTIONS", "true");
    // On, but without grants there would be no phone to ask: the tool stays away.
    vi.stubEnv("EXECUTION_GRANTS", "false");
    const without = await agentAsks([]);
    await without.ended;
    expect(without.offered()).toEqual([]);
    vi.stubEnv("EXECUTION_GRANTS", "true");
  }, 60_000);

  it.skipIf(!desktop).each((["type", "key", "scroll", "click"] as const).flatMap(op => [[op, false], [op, true]] as const))("the real desktop client: %s, in the background: %s", async (op, background) => {
    if (me) { expect((await http("DELETE", `/executor/v1/computers/${me.computerId}`)).status).toBe(200); me = undefined; }
    const folder = mkdtempSync(join(tmpdir(), "whole-path-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, "given.json"), JSON.stringify({ url, token, ip, handle: owner.handle, ...account, kid: "whole-path",
      publicKey, op, samePicture: true, proposed: true, background, phone: named }));
    let ended: { code: unknown; log: string } | undefined;
    execFile(desktop!, ["with_the_real_platform", "--ignored", "--nocapture"],
      { env: { PATH: process.env.PATH, HOME: folder, TMPDIR: folder, BRAAVO_WHOLE_PATH: folder }, timeout: 100_000 },
      (error, stdout, stderr) => { ended = { code: error ? error.code ?? "killed" : 0, log: stdout + stderr }; });
    await vi.waitFor(() => { if (!existsSync(join(folder, "computer.json"))) throw new Error(ended?.log ?? "still running"); }, { timeout: 60_000, interval: 100 });
    // The phone answers a click only with the picture the desktop itself took and sent, under its title.
    const seen = person(async (review, approvalId) => {
      if (review.toolName !== "computer.click.v1") return "APPROVED" as const;
      const { frame: f, binding } = (await until(async () => { const r = await frame(approvalId); return r.status === 200 && r; })).body;
      expect(createHash("sha256").update(Buffer.from(f.pngBase64, "base64")).digest("hex")).toBe(review.input.pngSha256);
      expect(binding).toMatchObject({ windowTitle: "Shopping list", background, x: 3, y: 4 });
      return "APPROVED" as const;
    });
    const asked = await agentAsks([actions[op]]);
    expect((await asked.ended).status).toBe("COMPLETED");
    await vi.waitFor(() => expect(ended).toBeDefined(), { timeout: 30_000 });
    expect(ended!.code, ended!.log).toBe(0);
    expect(asked.results.map(x => x.status), ended!.log).toEqual(["done"]);
    expect(JSON.parse(readFileSync(join(folder, "ended.json"), "utf8"))).toMatchObject({ outcome: "applied", confirmed: true, clicks: 1 });
    expect(seen).toHaveLength(op === "click" ? 2 : 1);
    const told = op === "click" ? seen[0].input : (seen[0].input.review as unknown as { target: Record<string, unknown> }).target;
    expect([told.windowTitle, told.background]).toEqual(["Shopping list", background || undefined]);
  }, 150_000);
});
