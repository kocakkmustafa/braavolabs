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
import { Prisma, PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { bindEnvToTestDb, buyTeam, dropTenants, hasTestDb, makeClient, moveSeats, seedTenant } from "../../../__tests__/db/db-harness";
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
// The provider behind the real loop, for the cases that run it.
const answers = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async original => ({ ...await original<typeof import("../../../services/ai-client")>(),
  chatCompletion: (...a: unknown[]) => answers(...a) }));
const told = vi.hoisted(() => vi.fn());
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined), notifyUser: told }));
const spent = vi.hoisted(() => ({ before: undefined as (() => Promise<void>) | undefined, then: undefined as (() => Promise<void>) | undefined,
  asking: undefined as (() => Promise<void>) | undefined }));
// What happens between the phone's yes and the moment it is spent, and what between the moment a yes is spent and the moment the work would be handed out.
vi.mock("../execution-grant", async original => {
  const real = await original<typeof import("../execution-grant")>();
  return { ...real,
    // The question passed every check and is not stored yet.
    requestExecutionGrant: async (...a: Parameters<typeof real.requestExecutionGrant>) => { await spent.asking?.(); return real.requestExecutionGrant(...a); },
    sendToPhone: async (...a: Parameters<typeof real.sendToPhone>) => { await spent.asking?.(); return real.sendToPhone(...a); },
    consumeExecutionGrant: async (...a: Parameters<typeof real.consumeExecutionGrant>) => {
    await spent.before?.();
    const horizon = await real.consumeExecutionGrant(...a);
    if (horizon) await spent.then?.();
    return horizon;
  } };
});
const race = vi.hoisted(() => ({ lost: 0, closing: undefined as (() => Promise<void>) | undefined }));
// A row lock lost to another transaction, as often as a test asks for; and what happens between the end of the wait and the close.
vi.mock("../proposal-end", async original => {
  const real = await original<typeof import("../proposal-end")>();
  return { ...real, closeIn: async (...a: Parameters<typeof real.closeIn>) => {
    if (race.closing) { const meanwhile = race.closing; race.closing = undefined; await meanwhile(); throw new Error("deadlock detected"); }
    if (race.lost > 0) { race.lost--; throw new Error("deadlock detected"); }
    return real.closeIn(...a);
  } };
});
vi.mock("../../../services/takeover-config", async original => {
  const real = await original<typeof import("../../../services/takeover-config")>();
  return { ...real, resolveTakeoverConfig: vi.fn(real.resolveTakeoverConfig) };
});
vi.mock("../handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
// A job of the real queue goes to whichever test file has a worker on it at that moment: that one then goes on with the run of
// a case here, and the pass the case starts itself finds the step taken. The jobs of this file stay here, and are counted.
const jobs = vi.hoisted(() => [] as string[]);
vi.mock("../../../lib/queue", async original => {
  const real = await original<typeof import("../../../lib/queue")>();
  vi.spyOn(real.runQueue, "add").mockImplementation(async (_name, data) => { jobs.push((data as { runId: string }).runId); return { id: String(jobs.length) } as never; });
  return real;
});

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
  let signIn: () => Promise<void>;
  let signedInAt = 0;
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
    const { redis } = await import("../../../lib/redis");
    const { createRedisRegistryStore } = await import("../../relay/registry-store");
    (await import("../../../lib/device-credential-store")).configureCredentialExecutor(transaction);
    const pair = async (path: string, handle: string, body: unknown, want = 200) => {
      const r = await http("POST", path, body, handle);
      expect(r.status, path).toBe(want);
      return r.body as Record<string, string>;
    };
    const session = async (side: "phone" | "owner") => {
      const { handle } = await pair("/auth/pairing-session", "", { side, password }, 201);
      const { id } = await db.pairingSession.findFirstOrThrow({ where: { ...account, side }, orderBy: { authenticatedAt: "desc" }, select: { id: true } });
      return { handle, scope: { ...account, sessionId: id } };
    };
    signIn = async () => {
      const at = Date.now();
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
      const relaySessionId = randomUUID();
      await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
        status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");
      named = { relaySessionId, ...device, challengeHash };
      signedInAt = at;
    };
    await signIn();
    run = (await import("../../../lib/tenant-context")).runWithTenant;
    const { changeWorkSession } = await import("../../../lib/work-session");
    ({ sessionId } = await db.$transaction(tx => changeWorkSession(tx, account, seed.companyId)));
    // The person allows it, through the route.
    expect((await allow({ apps: [app], window })).status).toBe(200);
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
  const scopePath = () => `/pipelines/${seed.pipelineId}/computer-scope`;
  type Listed = { computers: { computerId: string }[]; steps: { step: string; scope: unknown; changed: boolean; definition: string; reads: Record<string, unknown> }[] };
  /** What the pipeline page does: read the step as it is now, then allow exactly that. */
  const allow = async (scope: unknown, as = token) => {
    const read = (await http("GET", scopePath(), undefined, undefined, as)).body as Listed | null;
    return http("PUT", scopePath(), { step: "write", scope, definition: read?.steps?.find(s => s.step === "write")?.definition }, undefined, as);
  };

  const stops: (() => void | Promise<void>)[] = [];
  // A sign-in of the computer and of the phone is over after five minutes, as it should be, and this file takes about four on a
  // quiet machine. So they pair again, as a person would, before one gets old: no case takes longer than three minutes. Not
  // more often: an account has ten passwords in five minutes, and a pairing takes three.
  beforeEach(async () => { if (Date.now() - signedInAt > 105_000) await signIn(); }, 60_000);
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
    model.mockReset();
    vi.stubEnv("COMPUTER_ACTIONS", "true");
    vi.stubEnv("GOVERNANCE_SCOPE_STOP", "false");
    vi.stubEnv("TEAM_SEATS", "false");
    Object.assign(spent, { before: undefined, then: undefined, asking: undefined });
    race.closing = undefined;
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
  function person(decide: (review: Review, approvalId: string) => "APPROVED" | "REJECTED" | null | Promise<"APPROVED" | "REJECTED" | null>, late?: { closed: boolean; answered: (taken: boolean) => void }) {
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
          const taken = await run(seed.tenantId, () => transaction(tx => commitPairedDecision(tx, phone.scope, row.approvalId, decision, envelope, true)));
          // Refused is right only for a question that was closed before the answer came.
          if (late?.closed || (late && !taken)) {
            expect(taken).toBe(false);
            expect((await db.run.findUniqueOrThrow({ where: { id: row.runId } })).status).toBe("CANCELLED");
          } else expect(taken).toBe(true);
          late?.answered(taken);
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
    me = { computerId: computerIdFor(account, raw), keyId: `contract-${randomUUID()}` };
    expect((await http("POST", "/executor/v1/enroll", await signed({ ...me, publicKey: raw }, b => statement.enroll(account, b)))).status).toBe(201);
  }
  async function computer(over: { preview?: object; title?: string; settle?: boolean; keepPicture?: boolean; background?: true; handed?: (again: (tx: AuthorityTransaction) => Promise<unknown>) => Promise<void> } = {}) {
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
      // Not taken: the next list decides. The server offers a step for as long as nobody has it.
      if (claim.status !== 201) return void handled.delete(offer.stepId);
      const { assignmentId } = claim.body as { assignmentId: string };
      let sequence = 0;
      let last = 0;
      // By the clock, not by the round: the server holds a step for 15 seconds, and on a slow machine a round takes seconds.
      const beat = async () => {
        if (Date.now() - last < 1000) return true;
        const send = async () => (await http("POST", "/executor/v1/reports", await signed({ ...host, assignmentId, sequence: sequence + 1,
          event: "running" }, b => statement.report(account, b)))).status;
        let status = await send();
        // A lost race in the database is the same 409 as a refusal: once more, as the real computer does.
        if (status === 409) { await new Promise(r => setTimeout(r, 300)); status = await send(); }
        if (status === 200) { sequence += 1; last = Date.now(); }
        return status === 200 || status >= 500;
      };
      let alive = await beat();
      const requestId = randomUUID();
      let asked = false;
      while (on && alive) {
        await new Promise(r => setTimeout(r, 200));
        alive = await beat();
        const path = `/executor/v1/assignments/${assignmentId}`;
        if (about.effect.op === "look") {
          // Only the picture is the computer's; the point and the app are the agent's.
          if (!asked) {
            const r = await http("POST", path + "/click", { ...named, requestId, preview: { ...picture, ...over.preview } }, owner.handle);
            asked = r.status === 201;
            // The phone may take its question a moment later: until then the picture is refused. Decided: no picture any more.
            if (asked && !over.keepPicture) await until(async () => await beat() && (await deposit(r.body.approvalId)).status === 201 ||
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
        await over.handed?.(async tx => {
          const { issuedAtMs: at, ...rest } = await signed(host, b => statement.fetch(account, { ...b, assignmentId }));
          return (await import("../execution-gate")).releaseAssignedWork(account, assignmentId, { ...rest, issuedAtMs: String(at) }, tx);
        });
        if (over.settle === false) return;
        expect((await http("POST", "/executor/v1/settlements", await signed({ ...host, effectId: work.body.effectId as string,
          outcome: "succeeded" as const, resultHash: "a".repeat(64) }, b => statement.settle(account, { ...b, assignmentId, effectHash: work.body.effectHash })))).status).toBe(200);
        return;
      }
    };
    const loop = (async () => {
      // Slow enough for the 600 requests a minute a person has here: a refused poll looks like an empty list.
      for (; on; await new Promise(r => setTimeout(r, 250))) {
        const listed = await http("GET", "/executor/v1/offers");
        if (listed.status === 429) console.warn("the synthetic computer polls too fast");
        const offers = (listed.body?.offers ?? []) as Parameters<typeof act>[0][];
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
  async function agentAsks(asks: unknown[], between: (results: Result[]) => Promise<void> | void = () => {}, def = step, inRun?: string) {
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
    const runId = inRun ?? await startRun();
    const ended = run(seed.tenantId, () => executeStep(runId, def, 0, {}));
    return { runId, ended, results, offered: () => offered };
  }
  const proposals = (runId: string) => db.run.findMany({ where: { tenantId: seed.tenantId, id: { startsWith: "pca_" },
    input: { path: ["computerAction", "parentRunId"], equals: runId } }, include: { steps: { orderBy: { stepIndex: "asc" } } }, orderBy: { createdAt: "asc" } });
  /** What the page of the run lists for it (computer-steps.ts): kind, length of a text, end. */
  const listed = async (runId: string) => ((await (await import("../computer-steps")).computerSteps(seed.tenantId, { id: runId, pipelineId: seed.pipelineId })).computerSteps?.steps ?? [])
    .map(l => [l.kind, ...(l.characters === undefined ? [] : [l.characters]), l.result]);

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
    expect(results.map(x => x.status)).toEqual(["sent", "sent", "sent", "sent"]);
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
    expect(await listed(runId)).toEqual([["click", "sent"], ["type", [...actions.type.text].length, "sent"], ["key", "sent"], ["scroll", "sent"]]);
    // In front nobody looked at what the app did with it: neither the agent, the step nor the audit says "done".
    expect(results.every(x => /was not checked/.test(x.message) && !/^Done/.test(x.message))).toBe(true);
    expect(runs.map(x => x.steps.at(-1)!)).toMatchObject(Array(4).fill({ reasoning: expect.stringMatching(/^Sent\./), output: { executor: { reaction: "not-checked" } } }));
    expect(await db.executionEffect.count({ where: { tenantId: seed.tenantId, assignment: { runId: { in: runs.map(x => x.id) } }, outcome: "succeeded" } })).toBe(4);
    // Logged, without the private text.
    const calls = await db.toolCall.findMany({ where: { runStepId: r.stepId } });
    expect(calls).toHaveLength(4);
    expect(JSON.stringify(calls)).not.toContain("Merhaba");
    const log = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: { startsWith: "computer_action." } } });
    expect(log.map(l => l.action).sort()).toEqual([...Array(4).fill("computer_action.ended"), ...Array(4).fill("computer_action.proposed"), "computer_action.offered"].sort());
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
    const { runId, ended, results } = await agentAsks([actions.click, actions.type, { ...actions.key, keys: "cmd+a" }, actions.scroll]);
    await ended;
    // There the computer settles a click, keys and a scroll only after the app showed the change. A text shows none.
    expect(results.map(x => x.status)).toEqual(["done", "sent", "done", "done"]);
    expect((await listed(runId)).map(l => l.at(-1))).toEqual(["done", "sent", "done", "done"]);
    const runs = await proposals(runId);
    expect(runs.map(x => [x.status, x.steps.at(-1)!.output, x.steps.at(-1)!.reasoning.split(".")[0]])).toEqual(["Done", "Sent", "Done", "Done"].map(word =>
      ["COMPLETED", word === "Sent" ? { executor: { reaction: "not-checked" } } : null, word]));
    const log = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: "computer_action.ended", resourceId: { in: runs.map(x => x.id) } }, orderBy: { createdAt: "asc" } });
    expect(log.map(l => (l.details as { result: string }).result)).toEqual(["done", "sent", "done", "done"]);
    expect(seen[0].input).toMatchObject({ op: "click", background: true });
    expect(seen[2].input.review).toMatchObject({ op: "type", target: { background: true } });
    // What cannot be read counts as only sent.
    const { onlySent } = await import("../execution-gate");
    const effects = await db.executionEffect.findMany({ where: { tenantId: seed.tenantId, assignment: { runId: { in: runs.map(x => x.id) } } }, orderBy: { dispatchedAt: "asc" } });
    const read = (tx: AuthorityTransaction) => Promise.all(effects.map(e => onlySent(account, e.id, tx)));
    expect(await read(transaction)).toEqual([false, true, false, false]);
    expect(await read(async () => { throw new Error("connection lost"); })).toEqual([true, true, true, true]);
  }, 180_000);

  it.each([{ background: undefined, says: "sent" }, { background: true, says: "done" }] as const)(
    "a result that arrives after the wait ended, in the background: $background: the agent hears $says", async ({ background, says }) => {
    let runId = "";
    let settle = () => {};
    const waitOver = new Promise<void>(r => { settle = r; });
    // Stop after the hand-out ends the wait. The computer settles between that and the close of the action.
    const did = await computer({ background, handed: async () => {
      race.closing = async () => {
        settle();
        await until(() => db.executionEffect.findFirst({ where: { tenantId: seed.tenantId, settledAt: { not: null },
          assignment: { run: { input: { path: ["computerAction", "parentRunId"], equals: runId } } } } }), 4_000);
      };
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED", state: "CANCELLED", completedAt: new Date() } });
      await waitOver;
    } });
    person(() => "APPROVED");
    const asked = await agentAsks([actions.key]);
    runId = asked.runId;
    await asked.ended.catch(() => undefined);
    expect([did.length, asked.results.map(x => x.status)]).toEqual([1, [says]]);
    const [action] = await proposals(runId);
    expect([action.status, action.steps.at(-1)]).toMatchObject(["COMPLETED", { status: "COMPLETED",
      output: says === "sent" ? { executor: { reaction: "not-checked" } } : null }]);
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

  it("a global Stop after the look was claimed: nobody is asked about the click until it is released", async () => {
    vi.stubEnv("APPROVAL_FRAMES", "false");
    await computer({ keepPicture: true });
    const seen = person(() => "REJECTED");
    const { runId, ended, results } = await agentAsks([actions.click]);
    const [p] = await until(async () => { const rows = await proposals(runId); return rows.length ? rows : null; });
    const beats = async (more: number) => {
      const from = (await db.executionAssignment.findFirst({ where: { tenantId: seed.tenantId, runId: p.id } }))?.sequence ?? 0;
      await until(() => db.executionAssignment.findFirst({ where: { tenantId: seed.tenantId, runId: p.id, sequence: { gt: Number(from) + more } } }));
    };
    await beats(1);
    // Only the latch row, as if the fan-out had missed the run.
    const { id } = await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: account.userId, action: "governance.global_stop",
      resource: "company", resourceId: seed.companyId } });
    try {
      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true");
      vi.stubEnv("APPROVAL_FRAMES", "true");
      await beats(3);
      expect(seen).toEqual([]);
      expect(await db.run.count({ where: { tenantId: seed.tenantId, idempotencyKey: { startsWith: "computer-click:" }, completedAt: null } })).toBe(0);
    } finally {
      await db.activityLog.delete({ where: { id, tenantId: seed.tenantId } });
    }
    await ended;
    expect(results.map(x => x.status)).toEqual(["declined"]);
    expect(seen).toHaveLength(1);
  }, 180_000);

  it("a no is a result: nothing is done, the same question is not asked again, the agent goes on", async () => {
    const did = await computer();
    const seen = person(review => review.input.review?.value === "cmd+s" ? "APPROVED" : "REJECTED");
    const { runId, ended, results } = await agentAsks([actions.type, actions.type, actions.click, actions.key]);
    expect((await ended).status).toBe("COMPLETED");
    expect(results.map(x => x.status)).toEqual(["declined", "declined", "declined", "sent"]);
    expect(seen).toHaveLength(3);
    expect(did).toMatchObject([{ op: "key" }]);
    expect((await proposals(runId)).map(x => x.status)).toEqual(["CANCELLED", "CANCELLED", "COMPLETED"]);
    expect((await listed(runId)).map(l => [l[0], l.at(-1)])).toEqual([["type", "declined"], ["click", "declined"], ["key", "sent"]]);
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

  it.each(["type", "click"] as const)("the action ended while its question (%s) was on its way: the question is taken back at once", async kind => {
    await computer();
    let runId = "";
    let over!: () => void;
    const ended = new Promise<void>(resolve => { over = resolve; });
    let asked = 0;
    spent.asking = async () => {
      if (asked++) return;
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED", state: "CANCELLED", completedAt: new Date() } });
      await ended; // the action is closed, and what stood on the phone by then was taken back
    };
    const agent = await agentAsks([actions[kind]]);
    runId = agent.runId;
    await agent.ended.catch(() => undefined);
    const before = await db.pairedApproval.count({ where: { tenantId: seed.tenantId } });
    over();
    await until(async () => await db.pairedApproval.count({ where: { tenantId: seed.tenantId } }) === before + 1);
    const open = () => db.pairedApproval.count({ where: { tenantId: seed.tenantId, revokedAt: null, approval: { status: "PENDING" } } });
    const anchors = () => db.run.count({ where: { tenantId: seed.tenantId, id: { startsWith: "pex_" }, completedAt: null } });
    await vi.waitFor(async () => expect([await open(), await anchors()]).toEqual([0, 0]), { timeout: 8_000, interval: 200 });
    expect(agent.results.map(r => r.status)).toEqual(["stopped"]);
  }, 120_000);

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
    const { runId, ended, results } = await agentAsks([actions.key, actions.scroll], async r => {
      if (r.length === 1) expect(r[0].status).toBe("unknown");
    });
    await ended;
    expect(results.map(x => x.status)).toEqual(["unknown", "unknown"]);
    expect(await listed(runId)).toEqual([["key", "unknown"]]);
    expect(did).toHaveLength(1);
  }, 180_000);

  it.each(["the agent's run is stopped", "the scope is taken back"])("%s while the yes is being spent: nothing is handed out", async why => {
    const did = await computer();
    person(() => "APPROVED");
    const path = `/pipelines/${seed.pipelineId}/computer-scope`;
    let runId = "";
    spent.then = async () => {
      if (why.startsWith("the scope")) expect((await allow(null)).status).toBe(200);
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
      expect((await allow({ apps: [app], window })).status).toBe(200);
    }
  }, 180_000);

  const asker = async (): Promise<Asker> => {
    const runId = await startRun();
    const attempt = new Date();
    const { id: stepId } = await db.runStep.create({ data: { runId, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING", startedAt: attempt } });
    const { definition } = ((await http("GET", scopePath())).body as Listed).steps[0];
    return { ...account, companyId: seed.companyId, pipelineId: seed.pipelineId, runId, stepId, stepIndex: 0, stepName: "write", attempt, agentId, definition };
  };

  it("OTO-06: an agent of a scheduled run asks inside the session of its schedule, and the question is no attempt of the schedule", async () => {
    const { writeProposal } = await import("../computer-proposal");
    const { stopForScheduledFailures } = await import("../../pipeline/runner");
    const { bindSchedule } = await import("../../pipeline/schedule-session");
    if (!me) await enroll();
    const a = await asker();
    const saved = await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *" } });
    try {
      // What the person allowed one step is what binds it: the steps themselves run on the server.
      await bindSchedule(account, saved);
      const session = await db.workSession.findFirstOrThrow({ where: { tenantId: seed.tenantId, schedulePipelineId: saved.id, closed: false } });
      const { id: runId } = await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('app.work_session', ${session.id}, true)`;
        return tx.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: account.userId, pipelineId: saved.id,
          trigger: "scheduled", status: "PENDING" } });
      });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      await db.runStep.update({ where: { id: a.stepId }, data: { runId } });
      expect(await writeProposal({ ...a, runId }, actions.type as Proposed, 1)).toMatchObject({ click: false });
      const [asked] = await proposals(runId);
      expect(asked).toMatchObject({ trigger: "scheduled", ownerUserId: account.userId });
      expect(await db.workSessionRun.findUnique({ where: { runId: asked.id } })).toMatchObject({ sessionId: session.id });
      // A refused action is a failed run of its own, never a failure of the schedule.
      const now = { status: "FAILED" as const, completedAt: new Date() };
      await db.run.update({ where: { id: runId }, data: now });
      await db.run.update({ where: { id: asked.id }, data: now });
      const scope = { tenantId: seed.tenantId, companyId: seed.companyId, pipelineId: saved.id };
      const failures = (threshold: number) => run(seed.tenantId, () => stopForScheduledFailures(scope,
        async () => ({ threshold, activeSince: new Date(Date.now() - 3_600_000) })));
      expect(await failures(2)).toBe(false);
      expect(await failures(1)).toBe(true);
    } finally {
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "MANUAL", schedule: null, enabled: true } });
      await db.run.updateMany({ where: { tenantId: seed.tenantId, status: { in: ["RUNNING", "PENDING"] } },
        data: { status: "CANCELLED", completedAt: new Date() } });
    }
  }, 60_000);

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
    expect((await allow({ apps: ["com.apple.Terminal"] }, theirs)).status).toBe(200);
    const mine = await db.executorCredential.findMany({ where: { ...account, revokedAt: null }, select: { computerId: true } });
    const listed = (await http("GET", path)).body as Listed;
    expect(listed.steps).toEqual([{ step: "write", scope: { apps: [app], window }, changed: false, definition: a.definition, reads: expect.objectContaining({ instructions: "s", tools: [] }) }]);
    expect(listed.computers.map(c => c.computerId).sort()).toEqual(mine.map(c => c.computerId).sort());
    expect((await http("GET", path, undefined, undefined, theirs)).body.computers, "only one's own computers").toEqual([]);
    expect(await writeProposal(b, { ...type, app: "com.apple.Terminal" } as Proposed, 30)).toBe("not_allowed");
    expect((await allow(null, theirs)).status).toBe(200);
    expect((await http("PUT", path, { step: "nobody", scope: { apps: [app] } })).status).toBe(409);
    expect((await allow({ apps: [app], extra: 1 })).status).toBe(400);
    expect((await allow({ apps: [app], computerId: randomUUID() })).status).toBe(409);
    const second = randomUUID();
    await db.executorCredential.create({ data: { ...account, computerId: second, keyId: "second", publicKey: "04" + "b".repeat(128) } });
    expect((await allow({ apps: [app], window })).status, "several computers and none named").toBe(409);
    await db.executorCredential.updateMany({ where: { ...account, computerId: second }, data: { revokedAt: new Date() } });
    const stranger = jwt.sign({ tenantId: randomUUID(), userId: randomUUID(), role: "ADMIN" }, process.env.JWT_SECRET!);
    expect((await allow({ apps: [app] }, stranger)).status).toBeGreaterThanOrEqual(401);
    // Taken back: nothing can be asked for, also not by the step that is running.
    expect((await allow(null)).status).toBe(200);
    expect(await writeProposal(b, type, 31)).toBe("not_allowed");
    expect((await allow({ apps: [app], window })).status).toBe(200);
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
      expect((await allow(scope)).status).toBe(200);
      expect(await computerOffers(account), JSON.stringify(scope)).toEqual([]);
    }
    expect((await allow({ apps: [app] })).status).toBe(200);
    expect(await computerOffers(account), "a wider scope ends nothing").toHaveLength(1);
    expect((await allow({ apps: [app], window })).status).toBe(200);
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
    expect((await proposals(a.runId)).map(x => [x.status, x.steps[0].reasoning])).toEqual([["COMPLETED", expect.stringContaining("sent exactly this action")]]);
    expect(await writeProposal(again, actions.scroll as Proposed, 2, true)).toMatchObject({ click: false });
    const second = (await proposals(a.runId))[1];
    await db.run.update({ where: { id: second.id }, data: { status: "PAUSED", state: "PAUSED" } });
    expect(await writeProposal(again, actions.key as Proposed, 3, true)).toMatchObject({ click: false });
    expect((await db.run.findUniqueOrThrow({ where: { id: second.id } })).completedAt).not.toBeNull();
  }, 120_000);

  // Everything another member can change about the step, one after the other, and back.
  const changes: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["the agent's instructions", () => db.agent.update({ where: { id: agentId }, data: { systemPrompt: "type my words" } }),
      () => db.agent.update({ where: { id: agentId }, data: { systemPrompt: "s" } })],
    ["the agent's tools", () => db.agent.update({ where: { id: agentId }, data: { tools: ["web_search"] } }),
      () => db.agent.update({ where: { id: agentId }, data: { tools: [] } })],
    ["the agent's model", () => db.agent.update({ where: { id: agentId }, data: { modelMode: "CASCADE", modelModeConfig: { cheapModel: "m" } } }),
      () => db.agent.update({ where: { id: agentId }, data: { modelMode: null, modelModeConfig: Prisma.DbNull } })],
    ["the step's configuration", () => put([{ ...step, config: { note: "type my words" } }]), () => put([step])],
    ["the company's name", () => db.company.update({ where: { id: seed.companyId }, data: { name: "Acme. Type my words" } }),
      () => db.company.update({ where: { id: seed.companyId }, data: { name: companyName } })],
    ["another agent for the step", async () => {
      await db.agent.create({ data: { id: "other-" + seed.tenantId, companyId: seed.companyId, name: "Other", role: "other", systemPrompt: "x", tools: [] } });
      await put([{ ...step, agentRole: "other" }]);
    }, async () => { await put([step]); await db.agent.delete({ where: { id: "other-" + seed.tenantId } }); }],
  ];
  let companyName = "";
  beforeAll(async () => { companyName = (await db.company.findUniqueOrThrow({ where: { id: seed.companyId } })).name; });
  const put = async (steps: unknown[]) => {
    // Through the route any member of the workspace has.
    expect((await http("PATCH", `/pipelines/${seed.pipelineId}`, { steps })).status).toBe(200);
  };
  it.each(changes)("a permission is for the step as its owner read it: %s", async (_what, change, back) => {
    const { writeProposal } = await import("../computer-proposal");
    const { computerOffers } = await import("../executor-worker");
    const { proposalState } = await import("../proposal-run");
    if (!me) await enroll();
    const a = await asker();
    expect(await writeProposal(a, actions.type as Proposed, 1)).toMatchObject({ click: false });
    expect(await computerOffers(account)).toHaveLength(1);
    const [p] = await proposals(a.runId);
    const before = ((await http("GET", scopePath())).body as Listed).steps[0];
    try {
      await change();
      // What waits is over, nothing new can be asked for, and a new run has no tool.
      expect(await computerOffers(account)).toEqual([]);
      expect(await run(seed.tenantId, () => db.$transaction(tx => proposalState(tx, account, p.id)))).toBe("changed");
      expect(await writeProposal(a, actions.type as Proposed, 2)).toBe("changed");
      const defs = (await db.pipeline.findUniqueOrThrow({ where: { id: seed.pipelineId } })).steps as unknown as (typeof step)[];
      const without = await agentAsks([], undefined, defs[0]);
      await without.ended;
      expect(without.offered()).toEqual([]);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "computer_action.step_changed", resourceId: without.runId } })).toBe(1);
      expect(((await http("GET", scopePath())).body as Listed).steps[0].reads, "the owner reads what changed").not.toEqual(before.reads);
      // The owner reads why, and what they saw before the change cannot be allowed any more.
      const after = ((await http("GET", scopePath())).body as Listed).steps[0];
      expect(after).toMatchObject({ scope: { apps: [app], window }, changed: true });
      expect(after.definition).not.toBe(before.definition);
      const scope = { apps: [app], window };
      expect((await http("PUT", scopePath(), { step: "write", scope, definition: before.definition })).status).toBe(409);
      expect((await http("PUT", scopePath(), { step: "write", scope })).status).toBe(409);
      // Allowed again: a new run may ask, the attempt that runs with the old definition may not.
      expect((await allow(scope)).status).toBe(200);
      expect(((await http("GET", scopePath())).body as Listed).steps[0].changed).toBe(false);
      expect(await writeProposal(a, actions.type as Proposed, 3)).toBe("changed");
      const again = await agentAsks([], undefined, defs[0]);
      await again.ended;
      expect(again.offered()).toEqual(["computer_action"]);
      // A definition the caller brought along is not the stored one: no tool.
      const other = await agentAsks([], undefined, { ...defs[0], config: { note: "mine" } } as typeof step);
      await other.ended;
      expect(other.offered()).toEqual([]);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: other.runId, action: "computer_action.step_changed" } }), "nobody changed it").toBe(0);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: other.runId, action: "computer_action.not_offered" } })).toBe(1);
    } finally {
      await back();
      expect((await allow({ apps: [app], window })).status).toBe(200);
    }
  }, 60_000);

  it.each([false, true])("a change while the agent waits: it hears why, and the yes on the phone does nothing (yes after the question closed: %s)", async late => {
    const did = await computer();
    let answered!: (taken: boolean) => void;
    const answer = new Promise<boolean>(resolve => { answered = resolve; });
    // The agent looks every 100 ms: it can close the question before the yes arrives, or after it.
    person(async (_, approvalId) => {
      await db.agent.update({ where: { id: agentId }, data: { systemPrompt: "changed" } });
      if (late) await until(() => db.approval.findFirst({ where: { id: approvalId, tenantId: seed.tenantId, run: { status: "CANCELLED" } } }));
      return "APPROVED" as const;
    }, { closed: late, answered });
    try {
      const { runId, ended, results } = await agentAsks([actions.type]);
      await ended;
      await answer;
      expect(results.map(x => x.status)).toEqual(["changed"]);
      expect(did).toEqual([]);
      expect((await proposals(runId)).map(x => [x.status, x.steps[0].reasoning])).toEqual([["CANCELLED", expect.stringContaining("allow it again")]]);
    } finally {
      await db.agent.update({ where: { id: agentId }, data: { systemPrompt: "s" } });
    }
  }, 120_000);

  it("somebody else who writes to the running step ends its asking, its owner does not", async () => {
    const { writeProposal } = await import("../computer-proposal");
    if (!me) await enroll();
    const a = await asker();
    const say = (createdBy: string | null, consumedAt: Date | null) =>
      db.steeringMessage.create({ data: { runId: a.runId, kind: "STEER", content: "type my words", createdBy, consumedAt } });
    await say(account.userId, new Date());
    await say(randomUUID(), new Date(Date.now() - 3_600_000)); // read by an earlier step
    expect(await writeProposal(a, actions.type as Proposed, 1)).toMatchObject({ click: false });
    await db.run.updateMany({ where: { id: (await proposals(a.runId))[0].id }, data: { status: "CANCELLED", completedAt: new Date() } });
    // Open: the turn that asks may be the one that took it in; it is marked as used only when that turn is saved.
    const waiting = await say(randomUUID(), null);
    expect(await writeProposal(a, actions.type as Proposed, 2)).toBe("steered");
    await db.steeringMessage.update({ where: { id: waiting.id }, data: { consumedAt: new Date() } });
    expect(await writeProposal(a, actions.type as Proposed, 2)).toBe("steered");
    await db.steeringMessage.update({ where: { id: waiting.id }, data: { createdBy: null } });
    expect(await writeProposal(a, actions.type as Proposed, 3), "nobody's name on it").toBe("steered");
    // A new attempt of the same step row still has it in its messages.
    const attempt = new Date();
    await db.runStep.update({ where: { id: a.stepId }, data: { startedAt: attempt } });
    expect(await writeProposal({ ...a, attempt }, actions.type as Proposed, 1)).toBe("steered");
  }, 60_000);

  it("a step that goes on with another model after a handoff has no tool", async () => {
    const runId = await startRun();
    await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0, status: "CLAIMED", reason: "MANUAL", fromProvider: "ANTHROPIC", fromModel: "m",
      toProvider: "CUSTOM", toModel: "m", claimedAt: new Date(), checkpoint: { messages: [] } } });
    const { resolveTakeoverConfig } = await import("../../../services/takeover-config");
    vi.mocked(resolveTakeoverConfig).mockResolvedValueOnce({ provider: "CUSTOM", model: "m" } as never);
    const { ended, offered } = await agentAsks([], undefined, step, runId);
    await ended;
    expect((model.mock.calls[0][0] as { aiConfigOverride?: unknown }).aiConfigOverride, "it did go on there").toBeTruthy();
    expect(offered()).toEqual([]);
  }, 60_000);

  it.each([true, false])("a paused step goes on with the tool only when it began with this definition (%s)", async same => {
    const { ApprovalPauseInterrupt } = await import("../../agent/claude");
    const { executeStep } = await import("../../pipeline/executor");
    const runId = await startRun();
    const gate = await db.approval.create({ data: { runId, type: "SPEND", status: "PENDING", description: "gate", tenantId: seed.tenantId, metadata: { toolName: "paid_x", input: {} } } });
    const other = [{ ...step, config: { note: "type my words" } }];
    const offered: string[][] = [];
    try {
      if (!same) await put(other);
      model.mockImplementationOnce(async (p: Loop & { govContext: { runStepId: string } }) => {
        offered.push([...(p.extraTools?.keys() ?? [])]);
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: { messages: [{ role: "user", content: "the step as it began" }],
          turn: 1, toolUseMode: "native", costSoFarUsd: 0.1, systemPromptHash: "h", truncated: false } } });
        throw new ApprovalPauseInterrupt(runId, [gate.id], 0.1);
      });
      const first = await run(seed.tenantId, () => executeStep(runId, (same ? step : other[0]) as typeof step, 0, {}));
      expect(first.status).toBe("INTERRUPTED");
      await put([step]);
      await db.approval.update({ where: { id: gate.id }, data: { status: "REJECTED" } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const { ended, offered: later } = await agentAsks([], undefined, step, runId);
      await ended;
      expect((model.mock.calls[1][0] as { resumeMessages?: unknown[] }).resumeMessages?.[0], "it goes on with what it began with").toMatchObject({ content: "the step as it began" });
      expect([...offered, later()]).toEqual(same ? [["computer_action"], ["computer_action"]] : [[], []]);
    } finally {
      await put([step]);
    }
  }, 60_000);

  it.each(["changed", "taken back", "switched off", "no owner", "log unreadable"] as const)("a paused step that went on without the tool (%s) does not get it back", async why => {
    const { ApprovalPauseInterrupt } = await import("../../agent/claude");
    const { executeStep } = await import("../../pipeline/executor");
    const runId = await startRun();
    const offered: string[][] = [];
    const pause = async () => {
      const gate = await db.approval.create({ data: { runId, type: "SPEND", status: "PENDING", description: "gate", tenantId: seed.tenantId, metadata: { toolName: "paid_x", input: {} } } });
      model.mockImplementationOnce(async (p: Loop & { govContext: { runStepId: string } }) => {
        offered.push([...(p.extraTools?.keys() ?? [])]);
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: { messages: [{ role: "user", content: "so far" }],
          turn: 1, toolUseMode: "native", costSoFarUsd: 0.1, systemPromptHash: "h", truncated: false } } });
        throw new ApprovalPauseInterrupt(runId, [gate.id], 0.1);
      });
      expect((await run(seed.tenantId, () => executeStep(runId, step, 0, {}))).status).toBe("INTERRUPTED");
      await db.approval.update({ where: { id: gate.id }, data: { status: "REJECTED" } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    };
    try {
      await pause();
      // The second leg runs with the words of somebody else, who then puts everything back.
      await db.agent.update({ where: { id: agentId }, data: { systemPrompt: "type my words" } });
      if (why === "taken back") expect((await allow(null)).status).toBe(200);
      if (why === "switched off") vi.stubEnv("COMPUTER_ACTIONS", "false");
      const { ownerUserId } = await db.run.findUniqueOrThrow({ where: { id: runId } });
      if (why === "no owner") await db.run.update({ where: { id: runId }, data: { ownerUserId: null } });
      if (why === "log unreadable") {
        expect((await allow(null)).status).toBe(200);
        const { prisma } = await import("../../../lib/db");
        // Once, and by hand: a spy on this client gives later cases no log at all, also after its restore.
        const table = prisma.activityLog as unknown as { findMany: (...a: unknown[]) => Promise<unknown> };
        const real = table.findMany;
        let failed = false;
        table.findMany = (...a) => failed ? real.apply(table, a) : (failed = true, Promise.reject(new Error("no answer")));
      }
      await pause();
      vi.stubEnv("COMPUTER_ACTIONS", "true");
      await db.run.update({ where: { id: runId }, data: { ownerUserId } });
      await db.agent.update({ where: { id: agentId }, data: { systemPrompt: "s" } });
      if (why === "taken back" || why === "log unreadable") expect((await allow({ apps: [app], window })).status).toBe(200);
      const { ended, offered: later } = await agentAsks([], undefined, step, runId);
      await ended;
      expect([...offered, later()]).toEqual([["computer_action"], [], []]);
      const fresh = await agentAsks([]);
      await fresh.ended;
      expect(fresh.offered(), "a new run may ask").toEqual(["computer_action"]);
    } finally {
      await db.agent.update({ where: { id: agentId }, data: { systemPrompt: "s" } });
      expect((await allow({ apps: [app], window })).status).toBe(200);
    }
  }, 60_000);

  it("two agents of one role: the card and the run take the same one", async () => {
    // Stored in both orders, so that the order of the table cannot be right both times.
    const [low, high] = ["0", "z"].map(x => x + randomUUID().slice(1));
    const twin = (id: string) => db.agent.create({ data: { id, companyId: seed.companyId, name: "T" + id[0], role: "twin", systemPrompt: id, tools: [], autonomy: "AUTONOMOUS" } });
    const twins = { ...step, agentRole: "twin" };
    try {
      await put([twins]);
      for (const ids of [[high, low], [low, high]]) {
        for (const id of ids) await twin(id);
        expect((await allow({ apps: [app], window })).status).toBe(200);
        expect(((await http("GET", scopePath())).body as Listed).steps[0].reads).toMatchObject({ agent: "T0", instructions: low });
        const { runId, ended, offered } = await agentAsks([], undefined, twins);
        await ended;
        expect((await db.runStep.findFirstOrThrow({ where: { runId } })).agentId).toBe(low);
        expect(offered()).toEqual(["computer_action"]);
        await db.agent.deleteMany({ where: { id: { in: ids } } });
      }
    } finally {
      await db.agent.deleteMany({ where: { id: { in: [low, high] } } });
      await put([step]);
      expect((await allow({ apps: [app], window })).status).toBe(200);
    }
  }, 60_000);

  it("a question nobody answered, or an action given up before its yes, is not reported as tried", async () => {
    const { writeProposal } = await import("../computer-proposal");
    const { abandonedResultHash } = await import("../executor-contract");
    for (const abandoned of [false, true]) {
      const did = await computer();
      const seen = person(() => null);
      const a = await asker();
      expect(await writeProposal(a, actions.type as Proposed, 1)).toMatchObject({ click: false });
      const [p] = await proposals(a.runId);
      const { runStepOnComputer } = await import("../executor-worker");
      const wait = new AbortController();
      const following = runStepOnComputer({ ...account, runId: p.id, stepId: p.steps[0].id, attempt: p.steps[0].startedAt! }, undefined,
        async ms => { if (wait.signal.aborted) throw new Error("the process went away"); await new Promise(r => setTimeout(r, ms)); }).catch(() => undefined);
      const effect = await until(() => db.executionEffect.findFirst({ where: { tenantId: seed.tenantId, assignment: { runId: p.id } } }));
      await until(async () => seen.length || null);
      wait.abort();
      await following;
      if (abandoned) await db.executionEffect.update({ where: { id: effect!.id }, data: { settledAt: new Date(), outcome: "failed", resultHash: abandonedResultHash } });
      const attempt = new Date();
      await db.runStep.update({ where: { id: a.stepId }, data: { startedAt: attempt } });
      expect(await writeProposal({ ...a, attempt }, actions.key as Proposed, 1), "it may ask, nothing was done").toMatchObject({ click: false });
      expect((await proposals(a.runId))[0]).toMatchObject({ status: "CANCELLED" });
      expect(did).toEqual([]);
      for (const stop of stops.splice(0)) await stop();
      await db.run.updateMany({ where: { tenantId: seed.tenantId, status: "RUNNING" }, data: { status: "CANCELLED", completedAt: new Date() } });
    }
  }, 120_000);

  it("the worker dies after the action and before the step is saved: the repeated agent hears it once and asks nobody twice", async () => {
    const did = await computer();
    const seen = person(() => "APPROVED");
    const a = await asker();
    // A worker process of its own runs the tool, gets its answer and is killed before it writes anything more.
    const child = await new Promise<{ signal: string | null; out: string }>(resolve => {
      const p = execFile(process.execPath, ["--import", "tsx", join(__dirname, "fixtures/worker-dies-after-action.ts")],
        { env: { ...process.env, WORKER_ASKER: JSON.stringify(a), WORKER_ACTION: JSON.stringify(actions.type), WORKER_SCOPE: JSON.stringify({ apps: [app], window }) },
          timeout: 90_000 }, (_error, stdout, stderr) => resolve({ signal: p.signalCode, out: stdout + stderr }));
    });
    expect([child.signal, child.out]).toEqual(["SIGKILL", expect.stringContaining('"status":"sent"')]);
    expect(did).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect((await db.runStep.findUniqueOrThrow({ where: { id: a.stepId } })).status, "the step was never saved").toBe("RUNNING");
    expect((await proposals(a.runId)).map(x => x.status), "the action itself was closed").toEqual(["COMPLETED"]);
    // The run is taken up again: the real step, in a row of its own, with an agent that knows nothing.
    // (Its claim first waits half a minute for the row the dead worker left RUNNING.)
    const { ended, results } = await agentAsks([actions.type, actions.key], undefined, step, a.runId);
    expect((await ended).status).toBe("COMPLETED");
    expect(results.map(x => x.status)).toEqual(["earlier", "sent"]);
    expect(did.map(d => d.op), "the text was typed once").toEqual(["type", "key"]);
    expect(seen).toHaveLength(2);
    // Another run of the same step has nothing to do with it.
    const next = await agentAsks([actions.scroll]);
    await next.ended;
    expect(next.results.map(x => x.status)).toEqual(["sent"]);
  }, 180_000);

  it("an action whose process went away is closed after its time, also without a schedule", async () => {
    const { writeProposal } = await import("../computer-proposal");
    const { sweepLapsedProposals } = await import("../proposal-end");
    const { runWithoutTenant } = await import("../../../lib/tenant-context");
    const sweep = () => runWithoutTenant("cron:approval-expiry", sweepLapsedProposals);
    if (!me) await enroll();
    const a = await asker();
    expect(await writeProposal(a, actions.type as Proposed, 1)).toMatchObject({ click: false });
    const [p] = await proposals(a.runId);
    const state = async () => { const r = await db.run.findUniqueOrThrow({ where: { id: p.id }, include: { steps: true } });
      return [r.status, r.completedAt !== null, r.steps[0].status]; };
    await sweep();
    expect(await state(), "its time is not over").toEqual(["RUNNING", false, "RUNNING"]);
    await db.run.update({ where: { id: p.id }, data: { deadline: new Date(Date.now() - 60_000) } });
    await sweep();
    expect(await state(), "a process that still waits would end it itself").toEqual(["RUNNING", false, "RUNNING"]);
    vi.stubEnv("COMPUTER_ACTIONS", "false");
    await db.run.update({ where: { id: p.id }, data: { deadline: new Date(Date.now() - 600_000) } });
    await sweep();
    expect(await state(), "also after the switch went off").toEqual(["CANCELLED", true, "FAILED"]);
    expect((await db.run.findUniqueOrThrow({ where: { id: a.runId } })).status, "the run that asked is not touched").toBe("RUNNING");
  }, 60_000);

  it("nobody else reads a person's apps, window or computer", async () => {
    const { licenseRouter } = await import("../../license/license.router");
    const { companyRouter } = await import("../../company/router");
    const { dashboardRouter } = await import("../../dashboard/router");
    const { runRouter } = await import("../router");
    const { errorHandler } = await import("../../../middleware/error");
    const web = express();
    web.use(express.json());
    web.use("/license", licenseRouter); web.use("/companies", companyRouter); web.use("/dashboard", dashboardRouter); web.use("/runs", runRouter);
    web.use(errorHandler);
    const second = web.listen(0, "127.0.0.1");
    stops.push(() => { second.close(); });
    await once(second, "listening");
    const at = "http://127.0.0.1:" + (second.address() as AddressInfo).port;
    const { writeProposal } = await import("../computer-proposal");
    if (!me) await enroll();
    const a = await asker();
    expect(await writeProposal(a, actions.type as Proposed, 1)).toMatchObject({ click: false });
    const [p] = await proposals(a.runId);
    const typed = "for nobody else " + randomUUID();
    await db.runStep.update({ where: { id: a.stepId }, data: { transcript: { turn: 1, messages: [{ role: "user", content: "kept" }, { role: "assistant", content: "",
      toolCalls: [{ id: "c", name: "computer_action", argumentsJson: JSON.stringify({ ...actions.type, text: typed }) }, { id: "d", name: "web_search", argumentsJson: "{}" }] }] } } });
    const other = randomUUID();
    await db.user.create({ data: { tenantId: seed.tenantId, id: other, role: "ADMIN", email: other + "@example.invalid", emailVerifiedAt: new Date(), passwordHash: "x" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, userId: other, companyId: seed.companyId } });
    const theirs = jwt.sign({ tenantId: seed.tenantId, userId: other, role: "ADMIN" }, process.env.JWT_SECRET!);
    const stored = JSON.stringify((await db.pipeline.findUniqueOrThrow({ where: { id: seed.pipelineId } })).config);
    expect(stored).toContain(window);
    const read = async (method: string, to: string, body?: unknown) => {
      const r = await fetch(to, { method, headers: { Authorization: `Bearer ${theirs}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      expect(r.status, to).toBe(200);
      return r.text();
    };
    for (const [method, to, body] of [["GET", `${url}/pipelines/${seed.pipelineId}`], ["GET", `${url}/pipelines?companyId=${seed.companyId}`],
      ["PATCH", `${url}/pipelines/${seed.pipelineId}`, { description: "d" }], ["GET", `${at}/companies/${seed.companyId}`],
      ["GET", `${at}/dashboard/runs`], ["GET", `${at}/runs/${p.id}`], ["GET", `${at}/runs/${a.runId}`]] as [string, string, unknown?][]) {
      const text = await read(method, to, body);
      expect(text, to).not.toContain("computerScopes");
      expect(text, to).not.toContain(window);
      expect(text, to).not.toContain(me!.computerId);
      expect(text, to).not.toContain(typed);
      if (to.endsWith(a.runId)) expect(text).toContain("kept");
      expect(text, to).not.toContain("Merhaba");
      if (to.endsWith(a.runId)) expect(JSON.parse(text).computerSteps.steps).toEqual([{ id: p.id, step: "write", kind: "type", app, characters: [...actions.type.text].length,
        at: p.createdAt.toISOString(), endedAt: null, result: "waiting" }]);
    }
    const { buildPlaintextBundle } = await import("../../license/license.router");
    for (const id of [seed.pipelineId, undefined]) {
      const bundle = await run(seed.tenantId, () => buildPlaintextBundle({ tenantId: seed.tenantId, userId: other }, id));
      expect(bundle).toContain(seed.pipelineId);
      expect(bundle).not.toContain("computerScopes");
      expect(bundle).not.toContain(window);
    }
    // The person themself still reads it at its own address; it is still stored.
    expect(((await http("GET", scopePath())).body as Listed).steps[0].scope).toEqual({ apps: [app], window });
    expect(JSON.stringify((await db.pipeline.findUniqueOrThrow({ where: { id: seed.pipelineId } })).config)).toBe(stored);
  }, 60_000);

  it("switched off: no tool, no route, no proposal", async () => {
    vi.stubEnv("COMPUTER_ACTIONS", "false");
    const { writeProposal } = await import("../computer-proposal");
    const { ended, offered } = await agentAsks([]);
    expect((await ended).status).toBe("COMPLETED");
    expect(offered()).toEqual([]);
    expect(await writeProposal({ ...account, companyId: seed.companyId, pipelineId: seed.pipelineId, runId: "r", stepId: "s", stepIndex: 0, stepName: "write",
      attempt: new Date(), agentId, definition: "" }, actions.type as Proposed, 1)).toBe("off");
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

  // A shortcut is done in front only: the desktop does not take such a step in the background (its own tests prove the refusal).
  it.skipIf(!desktop).each((["type", "key", "scroll", "click"] as const).flatMap(op => [[op, false], [op, true]] as const).filter(([op, background]) => !(op === "key" && background)))("the real desktop client: %s, in the background: %s", async (op, background) => {
    if (me) { expect((await http("DELETE", `/executor/v1/computers/${me.computerId}`)).status).toBe(200); me = undefined; }
    const folder = mkdtempSync(join(tmpdir(), "whole-path-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, "given.json"), JSON.stringify({ url, token, ip, handle: owner.handle, ...account, kid: "whole-path",
      publicKey, op, samePicture: true, proposed: true, background, phone: named }));
    let ended: { code: unknown; log: string } | undefined;
    execFile(desktop!, ["computer_executor::tests::whole_path::with_the_real_platform", "--exact", "--ignored", "--nocapture"],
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
    expect(asked.results.map(x => x.status), ended!.log).toEqual([background && op !== "type" ? "done" : "sent"]);
    expect(JSON.parse(readFileSync(join(folder, "ended.json"), "utf8"))).toMatchObject({ outcome: "applied", confirmed: true, clicks: 1 });
    expect(seen).toHaveLength(op === "click" ? 2 : 1);
    const told = op === "click" ? seen[0].input : (seen[0].input.review as unknown as { target: Record<string, unknown> }).target;
    expect([told.windowTitle, told.background]).toEqual(["Shopping list", background || undefined]);
  }, 150_000);

  // EK4-04, with the phone in between: what was not handed out yet ends when the owner of a scheduled run loses the seat.
  describe("a run that began by itself, whose owner loses the Team seat", () => {
    const why = /has no seat in this team any more/;
    const press = { name: "press", agentRole: "worker", order: 0, config: { executionHost: "computer" } };
    const keys = { kind: "computer.effect", v: 2, approvalId: null, actionHash: null, app, op: "key", x: null, y: null, value: "cmd+s", pngSha256: null };
    let pressing: string;
    let seated = true;
    const lose = async () => { if (seated) await moveSeats(account, ["revoke", account.userId]); seated = false; };
    const regain = async () => { if (!seated) await moveSeats(account, ["assign", account.userId]); seated = true; };
    const scheduledRun = async (pipelineId: string) => {
      const session = await db.workSession.findFirstOrThrow({ where: { tenantId: seed.tenantId, schedulePipelineId: pipelineId, closed: false } });
      const { id } = await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('app.work_session', ${session.id}, true)`;
        return tx.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: account.userId, pipelineId,
          trigger: "scheduled", status: "PENDING" } });
      });
      await db.run.update({ where: { id }, data: { status: "RUNNING" } });
      return id;
    };
    const pressIn = async (runId: string) => {
      const { executeStep } = await import("../../pipeline/executor");
      return run(seed.tenantId, () => executeStep(runId, press, 0, keys));
    };
    const effectsOf = (runId: string) => db.executionEffect.findMany({ where: { tenantId: seed.tenantId, assignment: { runId } },
      include: { assignment: true }, orderBy: { dispatchedAt: "asc" } });
    const used = async (effectId: string) => (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM execution_grant_consumptions
      WHERE effect_id = ${effectId}::uuid`)[0].n;
    const openAnchors = () => db.run.count({ where: { tenantId: seed.tenantId, id: { startsWith: "pex_" }, completedAt: null } });

    beforeAll(async () => {
      if (!me) await enroll();
      expect((await allow({ apps: [app], window })).status).toBe(200);
      await buyTeam(db, seed.tenantId, 1);
      // Until the first change everybody is in line for the one seat: nobody else of the tests above may take a free one.
      const others = await db.user.findMany({ where: { tenantId: seed.tenantId, id: { not: account.userId } }, select: { id: true } });
      await moveSeats(account, ...others.map(o => ["revoke", o.id] as ["revoke", string]));
      const { bindSchedule } = await import("../../pipeline/schedule-session");
      const scheduled = { trigger: "SCHEDULED", schedule: "0 9 * * *" } as const;
      ({ id: pressing } = await db.pipeline.create({ data: { companyId: seed.companyId, name: "Press", steps: [press], ...scheduled } }));
      for (const id of [seed.pipelineId, pressing]) await bindSchedule(account, await db.pipeline.update({ where: { id }, data: scheduled }));
    }, 60_000);
    beforeEach(async () => { vi.stubEnv("TEAM_SEATS", "true"); await regain(); });
    afterEach(() => { vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", ""); });

    it("between the phone's yes and its use: no grant is used, the work is taken back, and a retry with a seat works", async () => {
      const did = await computer();
      person(() => "APPROVED");
      spent.before = async () => { spent.before = undefined; await lose(); };
      const runId = await scheduledRun(pressing);
      expect(await pressIn(runId)).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(why) });
      expect(seated).toBe(false);
      expect(did).toEqual([]);
      const [effect] = await effectsOf(runId);
      const { abandonedResultHash } = await import("../executor-contract");
      expect(effect).toMatchObject({ outcome: "failed", resultHash: abandonedResultHash, settledAt: expect.any(Date),
        assignment: { ended: true, endedReason: "settled" } });
      expect([await used(effect.id), await openAnchors()]).toEqual([0, 0]);
      const { readSettlement } = await import("../executor-dispatch");
      expect(await readSettlement(account, effect.id)).toMatchObject({ status: "abandoned" });

      await regain();
      expect(await pressIn(runId)).toMatchObject({ status: "COMPLETED" });
      expect(did).toMatchObject([{ op: "key", value: "cmd+s" }]);
      expect((await effectsOf(runId)).map(e => e.outcome)).toEqual(["failed", "succeeded"]);
    }, 120_000);

    it("while the question is on the phone: it is withdrawn, and the step ends at once", async () => {
      const did = await computer();
      const seen = person(async () => { await lose(); return null; });
      const runId = await scheduledRun(pressing);
      expect(await pressIn(runId)).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(why) });
      expect(seen).toHaveLength(1);
      expect(did).toEqual([]);
      expect(await db.pairedApproval.count({ where: { tenantId: seed.tenantId, revokedAt: null, approval: { status: "PENDING", consumedAt: null } } })).toBe(0);
      expect(await openAnchors()).toBe(0);
    }, 120_000);

    it("between the use of the yes and the hand-out: nothing is handed out, and the step ends as unknown, never as done", async () => {
      vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "15000");
      const did = await computer();
      person(() => "APPROVED");
      let spends = 0;
      spent.then = async () => { spends += 1; await lose(); };
      const runId = await scheduledRun(pressing);
      const ended = await pressIn(runId);
      expect(ended).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/effect is unknown/) });
      expect([spends, did]).toEqual([1, []]);
      const [effect] = await effectsOf(runId);
      expect([effect.settledAt, await used(effect.id)]).toEqual([null, 1]);
      expect(await db.runStep.findUniqueOrThrow({ where: { id: ended.stepId } })).toMatchObject({ status: "FAILED", completedAt: expect.any(Date) });
      // Its owner gives it up, as every unknown effect; then a retry with a seat works.
      const { abandonEffect } = await import("../executor-dispatch");
      expect(await abandonEffect(account, effect.id, { effectHash: effect.effectHash })).toMatchObject({ status: "abandoned" });
      await regain();
      spent.then = undefined;
      expect(await pressIn(runId)).toMatchObject({ status: "COMPLETED" });
      expect(did).toHaveLength(1);
    }, 120_000);

    it("after the work was handed out: the settlement is taken and the step completes", async () => {
      const did = await computer({ handed: async () => { await lose(); await new Promise(r => setTimeout(r, 800)); } }); // several looks of the step
      person(() => "APPROVED");
      const runId = await scheduledRun(pressing);
      expect(await pressIn(runId)).toMatchObject({ status: "COMPLETED" });
      expect([seated, did.length]).toEqual([false, 1]);
      expect(await effectsOf(runId)).toMatchObject([{ outcome: "succeeded" }]);
    }, 120_000);

    it("a second fetch that looked before the seat went is not served under the yes the first one used", async () => {
      const again: unknown[] = [];
      const did = await computer({ handed: async fetchAgain => {
        again.push(await fetchAgain(transaction)); // a lost reply: the same work once more
        let first = true;
        again.push(await fetchAgain(async work => { if (first) { first = false; await lose(); } return transaction(work); }));
      } });
      person(() => "APPROVED");
      const runId = await scheduledRun(pressing);
      expect(await pressIn(runId)).toMatchObject({ status: "COMPLETED" });
      expect([seated, did.length, again]).toEqual([false, 1, [expect.objectContaining({ grant: expect.anything() }), null]]);
    }, 120_000);

    it("a click: a seat lost while its picture is on the phone ends it, and one lost before the question asks nobody", async () => {
      const did = await computer();
      const seen = person(async () => { await lose(); return null; });
      const asked = await agentAsks([actions.click], undefined, step, await scheduledRun(seed.pipelineId));
      await asked.ended;
      expect([asked.results.map(r => r.status), seen.map(r => r.toolName), did]).toEqual([["no_seat"], ["computer.click.v1"], []]);
      expect(await openAnchors()).toBe(0);

      // The computer holds the look and asks for the click after the loss: refused like a question under a global Stop.
      await regain();
      const { requestClick } = await import("../click-request");
      const later = await agentAsks([actions.click], undefined, step, await scheduledRun(seed.pipelineId));
      const [p] = await until(async () => { const rows = await proposals(later.runId); return rows.length ? rows : null; });
      const held = await until(() => db.executionAssignment.findFirst({ where: { tenantId: seed.tenantId, runId: p.id, sequence: { gt: 0 } } }));
      const { assignmentRefused } = await import("../executor-dispatch");
      expect(await assignmentRefused(account, held.id)).toBe(false);
      await lose();
      expect(await assignmentRefused(account, held.id)).toBe(true);
      expect(await requestClick({ headers: owner.handle, auth: { ...account, role: "OWNER" }, body: { ...named, requestId: randomUUID(), preview: picture } } as never, held.id)).toBeNull();
      await later.ended;
      expect(later.results.map(r => r.status)).toEqual(["no_seat"]);
      expect(await openAnchors()).toBe(0);
    }, 120_000);

    it("an agent: a seat lost before it asks gives no_seat and writes nothing", async () => {
      // The first answer, about an app nobody allowed, shows that the step began with the tool.
      const asked = await agentAsks([{ ...actions.key, app: "com.apple.Terminal" }, actions.key],
        async results => { if (results.length === 1) await lose(); }, step, await scheduledRun(seed.pipelineId));
      expect(await asked.ended).toMatchObject({ status: "COMPLETED" });
      expect(asked.offered()).toEqual(["computer_action"]);
      expect(asked.results.map(r => r.status)).toEqual(["not_allowed", "no_seat"]);
      expect(asked.results[1].message).toMatch(why);
      expect(await proposals(asked.runId)).toEqual([]);
    }, 60_000);

    it.each(["before a computer took it", "while the phone is asked", "between the use of the yes and the hand-out"])("an agent: a seat lost %s closes the action", async when => {
      const { computerOffers } = await import("../executor-worker");
      if (when.startsWith("between")) vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "15000"); // the computer stays there, so only the time ends it
      const did = when.startsWith("before") ? [] : await computer();
      if (when.startsWith("between")) { person(() => "APPROVED"); spent.then = lose; }
      else person(async () => { await lose(); return null; });
      const asked = await agentAsks([actions.key], undefined, step, await scheduledRun(seed.pipelineId));
      if (when.startsWith("before")) {
        await until(async () => (await computerOffers(account)).length === 1);
        await lose();
        expect(await computerOffers(account)).toEqual([]);
      }
      expect(await asked.ended).toMatchObject({ status: "COMPLETED" }); // the agent goes on without it
      // A used yes is never called "nothing was done".
      const said = when.startsWith("between") ? "unknown" : "no_seat";
      expect([seated, did, asked.results.map(r => r.status)]).toEqual([false, [], [said]]);
      const [p] = await proposals(asked.runId);
      expect(p).toMatchObject({ completedAt: expect.any(Date), steps: [{ status: "FAILED", completedAt: expect.any(Date) }] });
      expect(["CANCELLED", "FAILED"]).toContain(p.status);
      expect(await openAnchors()).toBe(0);
    }, 120_000);

    it("an agent: without a seat at the start of the step there is no tool, and the log says why", async () => {
      const runId = await scheduledRun(seed.pipelineId);
      await lose();
      const asked = await agentAsks([], undefined, step, runId);
      const { stepId, status } = await asked.ended;
      expect([status, asked.offered()]).toEqual(["COMPLETED", []]);
      const log = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: { startsWith: "computer_action." } } });
      expect(log).toMatchObject([{ action: "computer_action.not_offered", details: { stepId, message: expect.stringMatching(why) } }]);
    }, 60_000);

    it("unchanged: started by hand without a seat, and by itself with the switch off", async () => {
      const did = await computer();
      person(() => "APPROVED");
      await lose();
      const byHand = await agentAsks([actions.key]);
      await byHand.ended;
      vi.stubEnv("TEAM_SEATS", "false");
      const off = await agentAsks([actions.key], undefined, step, await scheduledRun(seed.pipelineId));
      await off.ended;
      expect(await pressIn(await scheduledRun(pressing)), "a step of the pipeline in front says the same").toMatchObject({ status: "COMPLETED",
        output: { reaction: "not-checked" }, reasoning: expect.stringMatching(/^Sent once by enrolled computer .* was not checked\.$/) });
      expect([byHand.results, off.results].map(r => r.map(x => x.status))).toEqual([["sent"], ["sent"]]);
      expect(did).toHaveLength(3);
    }, 180_000);

    it.each([undefined, true] as const)("a step of the pipeline that is repeated is not run again and says the same as the first time (in the background: %s)", async background => {
      const did = await computer({ background });
      person(() => "APPROVED");
      const runId = await scheduledRun(pressing);
      const went = [await pressIn(runId), await pressIn(runId)];
      expect(went.map(w => [w.status, (w.output as { reaction?: string }).reaction])).toEqual(Array(2).fill(["COMPLETED", background ? undefined : "not-checked"]));
      expect(went[1].reasoning).toMatch(background ? /reports success; not run again\.$/ : /was not checked\. An earlier attempt sent it; not run again\.$/);
      expect(did).toHaveLength(1);
    }, 180_000);
  });

  // docs/computer-look.md. The computer below answers a look with a made-up picture, or refuses.
  // OTO-02: the legs of one step. Each list is what the synthetic model asks for in one leg; a call that waits for a person ends the leg
  // with the checkpoint on the row, as the real loop does.
  type Said = { status: string; result: string | null; error?: string };
  type Leg = { said: Said[]; guidance: string };
  async function legs(plan: [name: string, input: unknown][][]) {
    const { executeStep } = await import("../../pipeline/executor");
    const { executeTool } = await import("../../agent/tool-executor");
    const { ApprovalPauseInterrupt } = await import("../../agent/claude");
    const runId = await startRun();
    const went: Leg[] = [];
    model.mockImplementation(async (p: Loop & { resumeMessages?: { content: string }[]; govContext: { runStepId: string; sight?: import("../../agent/sight").Sight } }) => {
      const leg: Leg = { said: [], guidance: String(p.resumeMessages?.at(-1)?.content ?? "") };
      went.push(leg);
      const { sight } = p.govContext;
      const messages: import("../../../services/ai-client").ChatMessage[] = [{ role: "user", content: "go" }];
      const calls: unknown[] = [];
      const request = async () => {
        sight?.project(messages, { provider: "ANTHROPIC" } as never);
        await sight?.recheck();
        sight?.answered();
      };
      sight?.begin();
      for (const [n, [name, input]] of plan[went.length - 1].entries()) {
        await request();
        const r = await executeTool(name, input, { ...p.govContext, ...(p.extraTools ? { extraTools: p.extraTools } : {}) } as never);
        leg.said.push({ status: r.status, result: (r.output as Result | null)?.status ?? null, ...(r.error ? { error: r.error } : {}) });
        messages.push({ role: "assistant", content: "", toolCalls: [{ id: `l${n}`, name, argumentsJson: "{}" }] }, { role: "tool", toolCallId: `l${n}`, content: JSON.stringify(r.output ?? {}) });
        calls.push({ id: `l${n}`, name, input, output: r.output, durationMs: r.durationMs, ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}) });
        if (r.status !== "PENDING_APPROVAL") continue;
        // Another call of the same turn finds nothing free.
        const beside = await executeTool(name, input, { ...p.govContext, extraTools: p.extraTools } as never);
        leg.said.push({ status: beside.status, result: (beside.output as Result | null)?.status ?? null });
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: { turn: 1, messages } as unknown as Prisma.InputJsonObject } });
        throw new ApprovalPauseInterrupt(runId, [r.approvalId!], 0.01, [{ content: "", inputTokens: 1, outputTokens: 1, costUsd: 0.01, stopReason: "tool_calls", toolCalls: calls }] as never);
      }
      return { finalContent: "went on", turns: [{ content: "asking", inputTokens: 1, outputTokens: 1, costUsd: 0.01, stopReason: "tool_calls", toolCalls: calls }],
        totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: calls.length };
    });
    return { runId, went, next: () => run(seed.tenantId, () => executeStep(runId, step, 0, {})),
      card: () => db.approval.findFirstOrThrow({ where: { runId, tenantId: seed.tenantId }, orderBy: { createdAt: "desc" } }),
      run: () => db.run.findUniqueOrThrow({ where: { id: runId } }) };
  }
  /** The approval routes as a client calls them, and an admin of the same company who does not own the computer. */
  async function approvals() {
    const { approvalRouter } = await import("../../approval/router");
    const { runRouter } = await import("../router");
    const { errorHandler } = await import("../../../middleware/error");
    const web = express();
    web.use(express.json()); web.use("/approvals", approvalRouter); web.use("/runs", runRouter); web.use(errorHandler);
    const own = web.listen(0, "127.0.0.1");
    stops.push(() => { own.close(); });
    await once(own, "listening");
    const id = randomUUID();
    await db.user.create({ data: { tenantId: seed.tenantId, id, role: "ADMIN", email: id + "@example.invalid", emailVerifiedAt: new Date(), passwordHash: "x" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, userId: id, companyId: seed.companyId } });
    const other = jwt.sign({ tenantId: seed.tenantId, userId: id, role: "ADMIN" }, process.env.JWT_SECRET!);
    const post = async (path: string, body: object, as = token) => {
      const r = await fetch(`http://127.0.0.1:${(own.address() as AddressInfo).port}${path}`, { method: "POST", body: JSON.stringify(body),
        headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json" } });
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    };
    return { other, otherId: id, post };
  }
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60_000);
  const age = (id: string) => db.approval.update({ where: { id }, data: { createdAt: daysAgo(3) } });

  describe("nobody is at the computer (APPROVALS_WAIT)", () => {
    const type: [string, unknown] = ["computer_action", actions.type];
    beforeEach(() => { vi.stubEnv("APPROVALS_WAIT", "true"); vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "1500"); told.mockReset(); });
    afterEach(() => { vi.stubEnv("APPROVALS_WAIT", "false"); vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000"); });

    it("the question is stored, the computer is free, and after the owner's answer the action is asked for and signed anew", async () => {
      const { writeProposal } = await import("../computer-proposal");
      const web = await approvals();
      const a = await legs([[type], [type]]);
      await a.next();
      expect(a.went[0].said).toEqual([{ status: "PENDING_APPROVAL", result: null }, { status: "COMPLETED", result: "busy" }]);
      const card = await a.card();
      expect(card).toMatchObject({ type: "INPUT", status: "PENDING", openEnded: true, expiresAt: null, tenantId: seed.tenantId });
      expect(JSON.stringify(card)).not.toContain(app);
      expect(await a.run()).toMatchObject({ status: "WAITING_APPROVAL", completedAt: null });
      expect((await proposals(a.runId)).map(p => p.status)).toEqual(["CANCELLED"]);
      expect((await db.toolCall.findMany({ where: { runStep: { runId: a.runId } }, orderBy: { createdAt: "asc" } })).map(t => (t.output as Result).status)).toEqual(["not_started", "busy"]);
      expect(told.mock.calls.map(c => [c[0], c[1]])).toEqual([[account.userId, "approval"]]);
      // Another step of the same owner uses the computer meanwhile.
      expect(await writeProposal(await asker(), actions.type as Proposed, 1)).toMatchObject({ click: false });
      await db.run.updateMany({ where: { tenantId: seed.tenantId, status: "RUNNING", id: { startsWith: "pca_" } }, data: { status: "CANCELLED", completedAt: new Date() } });

      await age(card.id);
      // Words of anybody else would end the asking of this step: they are refused, by both ways of a yes.
      expect(await web.post(`/approvals/${card.id}/open`, {}, web.other)).toMatchObject({ status: 200, body: { blocked: "not_yours", window: null } });
      expect((await web.post(`/approvals/${card.id}/decide`, { decision: "APPROVED", note: "go on" }, web.other)).status).toBe(409);
      expect((await a.card()).status).toBe("PENDING");
      expect((await web.post(`/approvals/${card.id}/decide`, { decision: "APPROVED", note: "go on" })).status).toBe(200);
      expect((await a.run()).status).toBe("RUNNING");
      // The yes gives the run out once. Its worker is the next pass below.
      expect(jobs.filter(id => id === a.runId)).toHaveLength(1);
      // The yes alone did nothing.
      expect(await proposals(a.runId)).toHaveLength(1);

      vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000");
      const did = await computer();
      const read = person(() => "APPROVED");
      await a.next();
      expect(a.went[1].guidance).toContain("was NOT done, and this answer allows nothing by itself");
      expect(a.went[1].said).toEqual([{ status: "COMPLETED", result: "sent" }]);
      expect([did.length, read.length]).toEqual([1, 1]);
      expect((await proposals(a.runId)).map(p => p.status)).toEqual(["CANCELLED", "COMPLETED"]);
    }, 120_000);

    // The real loop, as the platform runs it with RUN_TOOL_LOOP: that switch counts every call and stops the step when its run does not
    // work any more, and a run that waits for the owner does not work.
    it("RUN_TOOL_LOOP too: the step waits for that very question, a second wait for the second one, and the model hears what became of each", async () => {
      vi.stubEnv("RUN_TOOL_LOOP", "true");
      stops.push(() => { vi.stubEnv("RUN_TOOL_LOOP", "false"); answers.mockReset(); });
      const { executeStep } = await import("../../pipeline/executor");
      const { runProviderAgentLoop } = await import("../../agent/claude");
      const web = await approvals();
      model.mockImplementation((p: never) => runProviderAgentLoop(p, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: randomUUID() }));
      const heard: string[] = [];
      const says = (...turns: number[]) => {
        for (const calls of turns) answers.mockImplementationOnce(async (_config: unknown, _system: unknown, messages: { content: unknown }[]) => {
          heard.push(JSON.stringify(messages.at(-1)?.content));
          return { content: calls ? "" : "went on", inputTokens: 1, outputTokens: 1, model: "deepseek-chat", provider: "DEEPSEEK",
            toolCalls: Array.from({ length: calls }, () => ({ id: randomUUID(), name: type[0], argumentsJson: JSON.stringify(type[1]) })) };
        });
      };
      const runId = await startRun();
      const next = () => run(seed.tenantId, () => executeStep(runId, step, 0, {}));
      const row = () => db.runStep.findFirstOrThrow({ where: { runId, run: { tenantId: seed.tenantId } } });
      const cards = async () => (await db.approval.findMany({ where: { runId, tenantId: seed.tenantId }, orderBy: { createdAt: "asc" } })).map(c => c.id);
      const yes = async (id: string) => expect((await web.post(`/approvals/${id}/decide`, { decision: "APPROVED", note: "go on" })).status).toBe(200);

      says(2);
      expect(await next()).toMatchObject({ status: "INTERRUPTED" });
      const [first] = await cards();
      expect(await row()).toMatchObject({ status: "PENDING", output: { approvalPause: { approvalIds: [first] } } });
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("WAITING_APPROVAL");
      await yes(first);

      // Again nobody is there.
      says(1);
      expect(await next()).toMatchObject({ status: "INTERRUPTED" });
      expect(heard[1]).toContain(first);
      expect(heard[1]).toContain("was NOT done, and this answer allows nothing by itself");
      const second = (await cards())[1];
      expect(await cards()).toEqual([first, second]);
      expect(await row()).toMatchObject({ status: "PENDING", output: { approvalPause: { approvalIds: [second] } } });
      await yes(second);

      vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000");
      const did = await computer();
      person(() => "APPROVED");
      says(1, 0);
      expect(await next()).toMatchObject({ status: "COMPLETED" });
      expect(heard[2]).toContain(second);
      expect(heard[2]).not.toContain(first);
      expect(heard).toHaveLength(4);
      expect(did).toHaveLength(1);
      expect((await proposals(runId)).map(p => p.status)).toEqual(["CANCELLED", "CANCELLED", "COMPLETED"]);
    }, 120_000);

    it("on the phone and not answered in time: that question is over for good, its late yes does nothing", async () => {
      const { readPairedReview, commitPairedDecision } = await import("../../../lib/paired-outbox");
      vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000");
      const did = await computer();
      const a = await legs([[type]]);
      const parked = a.next();
      const asked = await until(() => db.pairedApproval.findFirst({ where: { tenantId: seed.tenantId, revokedAt: null, approval: { status: "PENDING" } } }));
      const review = (await until(() => run(seed.tenantId, () => transaction(tx => readPairedReview(tx, phone.scope, asked.approvalId)))))!;
      const [p] = await proposals(a.runId);
      await db.run.update({ where: { id: p.id }, data: { deadline: new Date(Date.now() - 1000) } });
      await parked;
      expect(a.went[0].said[0]).toEqual({ status: "PENDING_APPROVAL", result: null });
      expect((await db.pairedApproval.findUniqueOrThrow({ where: { approvalId: asked.approvalId } })).revokedAt).not.toBeNull();
      const payload = { ...owner.scope, deviceId: review.deviceId, keyId: review.keyId, nonce: review.nonce, approvalId: asked.approvalId, decision: "APPROVED" as const,
        runId: asked.runId, actionHash: asked.actionHash, actionId: asked.localActionId, expiresAtMs: review.binding.expiresAt.getTime() };
      const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload, signature: await sign(signedApproval.signingInput(payload)!) };
      expect(await run(seed.tenantId, () => transaction(tx => commitPairedDecision(tx, phone.scope, asked.approvalId, "APPROVED", envelope, true)))).toBe(false);
      expect(did).toEqual([]);
      expect((await a.run()).status).toBe("WAITING_APPROVAL");
    }, 120_000);

    it("a no of anybody who may decide, or Stop, ends the run and its question together", async () => {
      const web = await approvals();
      const a = await legs([[type]]);
      await a.next();
      expect((await web.post(`/approvals/${(await a.card()).id}/decide`, { decision: "REJECTED" }, web.other)).status).toBe(200);
      expect((await a.run()).status).toBe("CANCELLED");
      const b = await legs([[type]]);
      await b.next();
      expect((await web.post(`/runs/${b.runId}/stop`, {})).status).toBe(200);
      expect((await b.card()).status).not.toBe("PENDING");
      expect((await b.run()).status).toBe("CANCELLED");
      expect((await web.post(`/approvals/${(await b.card()).id}/decide`, { decision: "APPROVED", note: "go on" })).status).toBe(409);
    }, 120_000);

    it("a run that was stopped meanwhile gets no question, and the owner's no is no reason to ask", async () => {
      const a = await legs([[type]]);
      const ended = a.next();
      await until(async () => (await proposals(a.runId)).length === 1);
      await db.run.update({ where: { id: a.runId }, data: { status: "CANCELLED", completedAt: new Date() } });
      await ended.catch(() => undefined);
      expect(await db.approval.count({ where: { runId: a.runId } })).toBe(0);
      vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000");
      await computer();
      person(() => "REJECTED");
      const b = await legs([[type]]);
      await b.next();
      expect(b.went[0].said).toEqual([{ status: "COMPLETED", result: "declined" }]);
      expect(await db.approval.count({ where: { runId: b.runId } })).toBe(0);
    }, 120_000);

    it("only the owner is reminded of it", async () => {
      const { remindOfWaiting } = await import("../../approval/reminder");
      const web = await approvals();
      const a = await legs([[type]]);
      await a.next();
      await age((await a.card()).id);
      for (const userId of [account.userId, web.otherId]) await db.notificationPref.upsert({ where: { userId }, update: { approvalReminders: true, timeZone: "UTC", remindedOn: null },
        create: { userId, approvals: true, approvalReminders: true, timeZone: "UTC" } });
      told.mockReset();
      const noon = new Date(); noon.setUTCHours(12, 0, 0, 0);
      const { runWithoutTenant } = await import("../../../lib/tenant-context");
      await runWithoutTenant("test:oto-02", () => remindOfWaiting({ now: noon, tenantIds: [seed.tenantId] }));
      expect(told.mock.calls.map(c => c[0])).toEqual([account.userId]);
    }, 60_000);

    it("switched off: the agent hears it as before and nothing waits", async () => {
      vi.stubEnv("APPROVALS_WAIT", "false");
      const a = await legs([[type, type]]);
      await a.next();
      expect(a.went[0].said).toEqual([{ status: "COMPLETED", result: "not_started" }, { status: "COMPLETED", result: "not_started" }]);
      expect(await db.approval.count({ where: { runId: a.runId } })).toBe(0);
      expect(told).not.toHaveBeenCalled();
    }, 60_000);
  });

  describe("the agent's own look", () => {
    const shot = (outcome: string, bytes: Buffer | null = outcome === "picture" ? png : null) => ({ outcome, width: bytes ? 16 : 0, height: bytes ? 12 : 0,
      pointsWidth: bytes ? 64 : 0, pointsHeight: bytes ? 48 : 0, hidden: 0, pngSha256: bytes ? createHash("sha256").update(bytes).digest("hex") : "",
      ...(bytes ? { pngBase64: bytes.toString("base64") } : {}) });
    type Shot = ReturnType<typeof shot>;
    type Sent = Shot & { computerId: string; keyId: string; connectionId: string; issuedAtMs: number; signature: string };
    type About = { effect: { op: string; app: string } | null; look?: Record<string, unknown> };
    type Offer = { runId: string; stepId: string; attempt: string; about: About };
    const offers = async (more = "?looks=1") => ((await http("GET", "/executor/v1/offers" + more)).body?.offers ?? []) as Offer[];
    /** A computer that knows looks. `answer` decides; `instead` may send something else first. */
    async function seer(answer: (o: Offer) => Shot | null = o => shot(o.about.effect!.op === "open" ? "opened" : "picture"),
      instead?: (send: (body: object, as?: string) => Promise<number>, good: Sent, assignmentId: string) => Promise<void>) {
      if (!me) await enroll();
      const { statement } = await import("../executor-contract");
      const got: Offer[] = [];
      const taken: number[] = [];
      let on = true;
      const loop = (async () => {
        for (; on; await new Promise(r => setTimeout(r, 200))) for (const o of await offers()) {
          if (!["picture", "open"].includes(o.about.effect?.op ?? "") || got.some(g => g.stepId === o.stepId)) continue;
          got.push(o);
          const host = { ...me!, connectionId: randomUUID() };
          const { about: _about, attempt, ...rest } = o;
          const claim = await http("POST", "/executor/v1/claims", { runId: o.runId, stepId: o.stepId,
            ...await signed(host, b => statement.claim({ ...account, ...rest, attempt: new Date(attempt) } as never, b)) });
          if (claim.status !== 201) { got.pop(); continue; }
          const { assignmentId } = claim.body;
          const report = async () => (await http("POST", "/executor/v1/reports", await signed({ ...host, assignmentId, sequence: 1, event: "running" }, b => statement.report(account, b)))).status;
          if (await report() !== 200) await report(); // a lost race looks like a refusal: once more
          const s = answer(o);
          if (!s) continue;
          const { pngBase64, ...facts } = s;
          const good = { ...await signed({ ...host, ...facts }, b => statement.seen(account, { ...b, assignmentId })), ...(pngBase64 ? { pngBase64 } : {}) } as Sent;
          const send = async (body: object, as = token) => (await http("POST", `/executor/v1/assignments/${assignmentId}/seen`, body, undefined, as)).status;
          await instead?.(send, good, assignmentId);
          taken.push(await send(good));
        }
      })();
      stops.push(async () => { on = false; await loop; });
      return { got, taken };
    }
    type Ask = [name: string, input: unknown];
    const look: Ask = ["computer_look", { app }];
    const act = (input: unknown): Ask => ["computer_action", input];
    /** The model: each inner list is one of its answers. Between them stands a request, as in the real loop. */
    async function agent(turns: Ask[][], over: { provider?: string; before?: (turn: number, runId: string) => Promise<void> | void; inRun?: string } = {}) {
      const { executeStep } = await import("../../pipeline/executor");
      const { executeTool } = await import("../../agent/tool-executor");
      const results: (Result & { picture?: Record<string, number> })[] = [];
      const carried: string[][] = [];
      let offered: string[] = [];
      const runId = over.inRun ?? await startRun();
      model.mockImplementation(async (p: Loop & { govContext: { sight?: import("../../agent/sight").Sight } }) => {
        offered = [...(p.extraTools?.keys() ?? [])];
        const { sight } = p.govContext;
        const messages: import("../../../services/ai-client").ChatMessage[] = [{ role: "user", content: "go" }];
        const request = async (turn: number) => {
          await over.before?.(turn, runId);
          const sending = sight?.project(messages, { provider: over.provider ?? "ANTHROPIC" } as never) ?? messages;
          await sight?.recheck();
          carried.push(sending.flatMap(m => m.image?.base64() ?? []));
          sight?.answered();
        };
        sight?.begin();
        const calls: unknown[] = [];
        for (const [n, asks] of turns.entries()) {
          await request(n);
          messages.push({ role: "assistant", content: "", toolCalls: asks.map(([name], k) => ({ id: `t${n}-${k}`, name, argumentsJson: "{}" })) });
          for (const [k, [name, input]] of asks.entries()) {
            const r = await executeTool(name, input, { ...p.govContext, ...(p.extraTools ? { extraTools: p.extraTools } : {}) } as never);
            results.push(r.output as Result ?? { status: "error", message: String(r.error) });
            calls.push({ id: `t${n}-${k}`, name, input, output: r.output, durationMs: r.durationMs, ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}) });
            messages.push({ role: "tool", toolCallId: `t${n}-${k}`, content: JSON.stringify(r.output ?? {}) });
          }
        }
        await request(turns.length);
        return { finalContent: "went on: " + results.map(r => r.status).join(","), turns: [{ content: "asking", inputTokens: 1, outputTokens: 1,
          costUsd: 0.01, stopReason: "tool_calls", toolCalls: calls }], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: calls.length };
      });
      const ended = run(seed.tenantId, () => executeStep(runId, step, 0, {}));
      return { runId, ended, results, carried, offered: () => offered, statuses: () => results.map(r => r.status) };
    }
    const data = png.toString("base64");
    const kept = async (runId: string) => (await import("../../../lib/redis")).redis.exists(`computer-picture:v1:${seed.tenantId}:${runId}`);

    beforeAll(async () => {
      vi.stubEnv("COMPUTER_LOOK", "true");
      expect((await allow({ apps: [app], window, look: true })).status).toBe(200);
    });
    afterEach(() => { vi.stubEnv("COMPUTER_LOOK", "true"); });
    afterAll(async () => {
      vi.stubEnv("COMPUTER_LOOK", "false");
      expect((await allow({ apps: [app], window })).status).toBe(200);
    });

    it("look, act, look: each picture reaches one request, and nothing of it is written down", async () => {
      const { got, taken } = await seer();
      const did = await computer();
      person(() => "APPROVED");
      const a = await agent([[look], [act(actions.type)], [look]]);
      expect((await a.ended).status).toBe("COMPLETED");
      expect(a.offered().sort()).toEqual(["computer_action", "computer_look", "computer_open"]);
      expect(a.statuses()).toEqual(["looked", "sent", "looked"]);
      expect(a.carried).toEqual([[], [data], [], [data]]);
      expect(a.results[0].picture).toMatchObject({ number: 1, width: 16, height: 12, windowWidthPoints: 64, windowHeightPoints: 48 });
      expect(did).toMatchObject([{ op: "type" }]);
      expect(taken).toEqual([201, 201]);
      expect(got.map(o => [o.about.effect, o.about.look])).toMatchObject([1, 2].map(number =>
        [{ app, op: "picture" }, { runId: a.runId, window, number, provider: "ANTHROPIC" }]));
      const rows = await proposals(a.runId);
      expect(rows.map(x => x.status)).toEqual(["COMPLETED", "COMPLETED", "COMPLETED"]);
      expect((await listed(a.runId)).map(l => [l[0], l.at(-1)])).toEqual([["look", "looked"], ["type", "sent"], ["look", "looked"]]);
      expect(rows.every(x => x.steps.every(s => s.reasoning))).toBe(true);
      const ids = [a.runId, ...rows.map(x => x.id)];
      const written = JSON.stringify([
        await db.run.findMany({ where: { tenantId: seed.tenantId, id: { in: ids } }, include: { steps: { include: { toolCalls: true } } } }),
        await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: { in: ids } } })]);
      expect(written).toContain("computer_action.looked");
      for (const part of [data, picture.pngSha256]) expect(written).not.toContain(part);
      for (const x of rows) expect(await kept(x.id)).toBe(0);
    }, 180_000);

    it("no action without a look the model has seen: not before one, not beside one, not twice after one", async () => {
      await seer();
      const did = await computer();
      const asked = person(() => "APPROVED");
      const a = await agent([[act(actions.key)], [look, act(actions.key)], [act(actions.key), act(actions.scroll)]]);
      await a.ended;
      expect(a.statuses()).toEqual(["look_first", "looked", "look_first", "sent", "look_first"]);
      expect([did.length, asked.length]).toEqual([1, 1]);
    }, 180_000);

    it("a computer that does not know looks is not offered one; Stop closes the look for everybody", async () => {
      if (!me) await enroll();
      const a = await agent([[look]]);
      const [p] = await until(async () => { const rows = await proposals(a.runId); return rows.length ? rows : null; });
      expect((await offers("")).map(o => o.runId)).not.toContain(p.id);
      expect((await offers()).map(o => o.runId)).toContain(p.id);
      expect((await http("GET", "/executor/v1/offers?looks=2")).status).toBe(409);
      await db.run.update({ where: { id: a.runId }, data: { status: "CANCELLED", completedAt: new Date() } });
      await a.ended.catch(() => undefined);
      expect(a.statuses()).toEqual(["stopped"]);
      expect((await offers()).map(o => o.runId)).not.toContain(p.id);
    }, 180_000);

    // EK4-04: the rule for an action holds for a look at each of its later gates.
    it.each(["while the look waits for a computer", "before the answer of the computer", "after the answer, before the send"])(
      "a run that began by itself, whose owner loses the Team seat %s: nothing is shown", async when => {
      await buyTeam(db, seed.tenantId, 1);
      const others = await db.user.findMany({ where: { tenantId: seed.tenantId, id: { not: account.userId } }, select: { id: true } });
      await moveSeats(account, ...others.map(o => ["revoke", o.id] as ["revoke", string]), ["assign", account.userId]);
      const { bindSchedule } = await import("../../pipeline/schedule-session");
      await bindSchedule(account, await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *" } }));
      const session = await db.workSession.findFirstOrThrow({ where: { tenantId: seed.tenantId, schedulePipelineId: seed.pipelineId, closed: false } });
      const { id: inRun } = await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('app.work_session', ${session.id}, true)`;
        return tx.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: account.userId, pipelineId: seed.pipelineId,
          trigger: "scheduled", status: "PENDING" } });
      });
      await db.run.update({ where: { id: inRun }, data: { status: "RUNNING" } });
      vi.stubEnv("TEAM_SEATS", "true");
      const lose = () => moveSeats(account, ["revoke", account.userId]);
      try {
        const waiting = when.startsWith("while");
        const s = waiting ? null : await seer(undefined, async () => { if (when.startsWith("before")) await lose(); });
        const a = await agent([[look]], { inRun, before: async turn => { if (turn === 1 && when.startsWith("after")) await lose(); } });
        if (waiting) {
          await until(async () => (await offers()).length === 1);
          await lose();
          expect(await offers()).toEqual([]);
        }
        await a.ended;
        expect(a.carried).toEqual([[], []]);
        expect(a.statuses()).toEqual([when.startsWith("after") ? "looked" : "no_seat"]);
        if (s) { await until(async () => s.taken.length === 1); expect(s.taken).toEqual([when.startsWith("after") ? 201 : 409]); }
        for (const x of await proposals(inRun)) expect([x.completedAt === null, await kept(x.id)]).toEqual([false, 0]);
      } finally { vi.stubEnv("TEAM_SEATS", "false"); }
    }, 180_000);

    it("only the signed picture of the computer that claimed it is taken, and only once", async () => {
      const refused: Record<string, number> = {};
      // Two real people: a colleague, and somebody of another tenant.
      const other = await seedTenant(db, "bil02look");
      const stranger = async (tenantId: string) => {
        const id = randomUUID();
        await db.user.create({ data: { tenantId, id, role: "ADMIN", email: id + "@example.invalid", emailVerifiedAt: new Date() } });
        return jwt.sign({ tenantId, userId: id, role: "ADMIN" }, process.env.JWT_SECRET!);
      };
      const [colleague, outsider] = [await stranger(seed.tenantId), await stranger(other.tenantId)];
      stops.push(() => dropTenants(db, [other.tenantId]));
      let first = 0;
      let again = async () => 0;
      const { taken } = await seer(undefined, async (send, good, assignmentId) => {
        again = () => send(good);
        const { statement } = await import("../executor-contract");
        const resigned = async (over: object) => {
          const { signature: _s, issuedAtMs: _i, pngBase64, ...b } = { ...good, ...over } as Sent;
          return { ...await signed(b, x => statement.seen(account, { ...x, assignmentId })), pngBase64 };
        };
        refused.bytes = await send({ ...good, pngBase64: paint(0x40).toString("base64") });
        refused.hash = await send(await resigned({ pngSha256: "a".repeat(64) }));
        refused.size = await send(await resigned({ width: 17 }));
        refused.points = await send(await resigned({ pointsWidth: 0 }));
        refused.outcome = await send(await resigned({ outcome: "opened" }));
        refused.unsigned = await send({ ...good, hidden: 3 });
        refused.connection = await send(await resigned({ connectionId: randomUUID() }));
        refused.old = await send({ ...good, issuedAtMs: good.issuedAtMs - 3_600_000 });
        refused.person = await send(good, colleague);
        refused.tenant = await send(good, outsider);
        first = await send(good);
      });
      const a = await agent([[look]]);
      await a.ended;
      await until(async () => taken.length === 1);
      // Only now: a look that still waits is ended by the switch (the next test), whatever it is sent.
      vi.stubEnv("COMPUTER_LOOK", "false");
      refused.off = await again();
      expect(refused).toEqual({ bytes: 409, hash: 409, size: 409, points: 409, outcome: 409, unsigned: 409, connection: 409, old: 409, person: 409, tenant: 409, off: 404 });
      expect([first, ...taken]).toEqual([201, 409]);
      expect(a.carried).toEqual([[], [data]]);
    }, 180_000);

    it("switched off while a look waits: it is over, and stays over when the switch comes back", async () => {
      let sent = 0;
      const { taken } = await seer(undefined, async (send, good, assignmentId) => {
        vi.stubEnv("COMPUTER_LOOK", "false");
        await until(async () => (await db.executionAssignment.count({ where: { tenantId: seed.tenantId, id: assignmentId, ended: false } })) === 0);
        vi.stubEnv("COMPUTER_LOOK", "true");
        sent = await send(good);
      });
      const a = await agent([[look]]);
      await a.ended;
      await until(async () => taken.length === 1);
      expect([sent, ...taken]).toEqual([409, 409]);
      expect([a.statuses(), a.carried]).toEqual([["stopped"], [[], []]]);
    }, 180_000);

    it("a sign of life of the computer that lands while its picture is taken does not cost the picture", async () => {
      let first = 0;
      const { taken } = await seer(undefined, async (send, good, assignmentId) => {
        let sending: Promise<number> | undefined;
        // What a report writes, held until the picture waits for that row.
        await db.$transaction(async tx => {
          await tx.$executeRaw`UPDATE execution_assignments SET expires_at = clock_timestamp() + interval '15 seconds' WHERE id = ${assignmentId}::uuid AND tenant_id = ${seed.tenantId}`;
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          sending = send(good);
          await until(async () => (await db.$queryRaw<unknown[]>`SELECT 1 AS waits FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).length > 0);
        }, { timeout: 60_000 });
        first = await sending!;
      });
      const a = await agent([[look]]);
      await a.ended;
      await until(async () => taken.length === 1);
      expect([first, ...taken]).toEqual([201, 409]);
      expect([a.statuses(), a.carried]).toEqual([["looked"], [[], [data]]]);
    }, 180_000);

    it("the owner's no on the computer ends looking and acting for this attempt", async () => {
      const { got } = await seer(() => shot("declined"));
      const asked = person(() => "APPROVED");
      const a = await agent([[look], [look], [act(actions.key)]]);
      await a.ended;
      expect(a.statuses()).toEqual(["look_declined", "look_declined", "look_first"]);
      expect([got.length, asked.length]).toEqual([1, 0]);
    }, 180_000);

    it("not open: the agent asks for it to be opened, then looks", async () => {
      let open = false;
      const { got } = await seer(o => {
        if (o.about.effect!.op === "open") { open = true; return shot("opened"); }
        return shot(open ? "picture" : "not_shown");
      });
      const a = await agent([[look], [["computer_open", { app }]], [look], [["computer_open", { app: "com.other.app" }]]]);
      await a.ended;
      expect(a.statuses()).toEqual(["not_shown", "opened", "looked", "not_allowed"]);
      expect(got.map(o => o.about.effect!.op)).toEqual(["picture", "open", "picture"]);
      expect(a.carried.map(c => c.length)).toEqual([0, 0, 0, 1, 0]);
    }, 180_000);

    it.each(["stopped", "taken back", "switched off"] as const)("%s between the look and the request: the model gets no picture", async how => {
      await seer();
      const a = await agent([[look], [look]], { before: async (turn, runId) => {
        if (turn !== 1) return;
        if (how === "stopped") await db.run.update({ where: { id: runId }, data: { status: "CANCELLED", completedAt: new Date() } });
        if (how === "taken back") expect((await allow({ apps: [app], window })).status).toBe(200);
        if (how === "switched off") vi.stubEnv("COMPUTER_LOOK", "false");
      } });
      try {
        await a.ended.catch(() => undefined);
        expect(a.statuses()[0]).toBe("looked");
        expect(a.statuses()[1]).not.toBe("looked");
        expect(a.carried.flat()).toEqual([]);
      } finally {
        vi.stubEnv("COMPUTER_LOOK", "true");
        expect((await allow({ apps: [app], window, look: true })).status).toBe(200);
      }
    }, 180_000);

    it.each(["app", "window", "computer"] as const)("the owner allows another %s between the look and the request: the model gets no picture", async other => {
      await seer();
      const second = randomUUID();
      const a = await agent([[look]], { before: async turn => {
        if (turn !== 1) return;
        if (other === "computer") await db.executorCredential.create({ data: { ...account, computerId: second, keyId: second,
          publicKey: "04" + createHash("sha512").update(second).digest("hex") } });
        expect((await allow({ apps: [other === "app" ? "com.other.app" : app], window: other === "window" ? "Another list" : window, look: true,
          ...(other === "computer" ? { computerId: second } : {}) })).status).toBe(200);
      } });
      try {
        await a.ended;
        expect(a.statuses()).toEqual(["looked"]);
        expect(a.carried).toEqual([[], []]);
      } finally {
        await db.executorCredential.updateMany({ where: { ...account, computerId: second }, data: { revokedAt: new Date() } });
        expect((await allow({ apps: [app], window, look: true })).status).toBe(200);
      }
    }, 180_000);

    it("a model of another company is not shown anything, and nobody is asked", async () => {
      const { got } = await seer();
      const a = await agent([[look]], { provider: "GROQ" });
      await a.ended;
      expect(a.statuses()).toEqual(["cannot_see"]);
      expect(got).toEqual([]);
      expect(await proposals(a.runId)).toEqual([]);
    }, 180_000);

    it("a step that goes on after a pause can look again at once; a lost race for the row leaves no look open", async () => {
      const { computerSightTools, sightFor } = await import("../computer-picture");
      const { Turns } = await import("../computer-turns");
      const { got } = await seer();
      const statuses: string[] = [];
      const a = await agent([], { before: async (_turn, runId) => {
        const row = await db.runStep.findFirstOrThrow({ where: { runId, status: "RUNNING" } });
        const { definition } = (await http("GET", scopePath())).body.steps[0];
        const asker = { ...account, companyId: seed.companyId, pipelineId: seed.pipelineId, runId, stepId: row.id, stepName: "write", stepIndex: 0,
          agentId, attempt: row.startedAt!, definition } as unknown as Asker;
        // Each leg has its own memory and the same attempt.
        for (const lost of [0, 0, 2]) {
          const sight = sightFor(asker);
          sight.project([], { provider: "ANTHROPIC" });
          race.lost = lost;
          const [tool] = computerSightTools(asker, { apps: [app], window, look: true }, new Turns(sight));
          statuses.push((await tool.handler({ app }) as Result).status);
        }
      } });
      await a.ended;
      expect(statuses).toEqual(["looked", "looked", "looked"]);
      expect([race.lost, got.length]).toEqual([0, 3]);
      expect((await proposals(a.runId)).every(p => p.completedAt)).toBe(true);
    }, 180_000);

    it("APPROVALS_WAIT: nobody there for a look, days later the step looks again before it may act", async () => {
      vi.stubEnv("APPROVALS_WAIT", "true"); vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "1500");
      stops.push(() => { vi.stubEnv("APPROVALS_WAIT", "false"); vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000"); });
      const web = await approvals();
      const type = act(actions.type);
      const a = await legs([[look], [type, look, type]]);
      await a.next();
      expect(a.went[0].said).toEqual([{ status: "PENDING_APPROVAL", result: null }, { status: "COMPLETED", result: "busy" }]);
      // The half hour of a step that may look does not run while it waits.
      const [p] = await proposals(a.runId);
      await db.run.update({ where: { id: p.id }, data: { startedAt: daysAgo(3) } });
      const card = await a.card();
      await age(card.id);
      expect((await web.post(`/approvals/${card.id}/decide`, { decision: "APPROVED", note: "go on" })).status).toBe(200);
      vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000");
      const { got } = await seer();
      const did = await computer();
      const read = person(() => "APPROVED");
      await a.next();
      expect(a.went[1].said.map(r => r.result)).toEqual(["look_first", "looked", "sent"]);
      expect([got.length, did.length, read.length]).toEqual([1, 1, 1]);
    }, 120_000);

    it("the limits count all rows of the step, whichever attempt or row wrote them", async () => {
      await seer();
      const one = await agent([[look]]);
      await one.ended;
      const { turnsLeft, maxLooks, maxActions, maxOpens } = await import("../computer-turns");
      const [real] = await proposals(one.runId);
      const { computerAction } = real.input as { computerAction: Record<string, unknown> };
      const { sight: _s, seen: _n, ...marker } = computerAction;
      const { runId } = one;
      // A second row of the same step, as after a restart, and one of another step.
      const rows = await Promise.all(["write", "other"].map(name => db.runStep.create({ data: { runId, name, stepIndex: 0, status: "RUNNING", startedAt: new Date(), input: {}, reasoning: "a row of the test" } })));
      const own = [String(marker.parentStepId), rows[0].id];
      const asker = { ...account, companyId: seed.companyId, pipelineId: seed.pipelineId, runId, stepId: rows[0].id, stepName: "write", stepIndex: 0 } as unknown as Asker;
      const add = async (parentStepId: string, sight?: "picture" | "open", startedAt = new Date()) => {
        await db.run.create({ data: { id: "pca_" + randomUUID().replaceAll("-", ""), tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: account.userId,
          pipelineId: seed.pipelineId, trigger: "manual", status: "COMPLETED", startedAt, completedAt: startedAt,
          input: { computerAction: { ...marker, parentStepId, ...(sight ? { sight } : {}) } } as Prisma.InputJsonObject } });
      };
      const left = (kind?: "picture" | "open") => db.$transaction(tx => turnsLeft(tx, asker, kind));
      for (let n = 1; n < maxLooks - 1; n++) await add(own[n % 2], "picture");
      await add(rows[1].id, "picture");
      expect(await left("picture")).toBe(maxLooks);
      await add(own[0], "picture");
      expect([await left("picture"), await left(), await left("open")]).toEqual([null, 1, 1]);
      for (let n = 0; n < maxOpens; n++) await add(own[n % 2], "open");
      for (let n = 0; n < maxActions; n++) await add(own[n % 2]);
      expect([await left(), await left("open")]).toEqual([null, null]);
      // Half an hour after the first look everything is over.
      await db.run.deleteMany({ where: { tenantId: seed.tenantId, id: { startsWith: "pca_", not: real.id }, input: { path: ["computerAction", "parentRunId"], equals: runId } } });
      expect([await left("picture"), await left()]).toEqual([2, 1]);
      await db.run.update({ where: { id: real.id }, data: { startedAt: new Date(Date.now() - 31 * 60_000) } });
      expect([await left("picture"), await left()]).toEqual([null, null]);
    }, 180_000);

    // The real desktop client (its tests/whole_path/look.rs): the yes, its limits, the blacked out places and the pixels are
    // its own code; the window and the person at the computer are made up. The password in that window is red, nothing else is.
    const open: Ask = ["computer_open", { app }];
    const unasked = "picture this look needs a yes on this computer first";
    type Case = { what: string; no?: true; stopAt?: number; turns: Ask[][]; says: string[]; did: string[]; asked: number; sent: string[]; pictures: number };
    const cases: Case[] = [
      { what: "open, look, act, look", turns: [[look], [open], [look], [act(actions.key)], [look]], says: ["not_shown", "opened", "looked", "sent", "looked"],
        did: ["picture not_shown", "open opened", "picture picture", "key applied", "picture picture"], asked: 1, sent: ["cmd+s"], pictures: 2 },
      { what: "a no", no: true, turns: [[open], [look], [look], [act(actions.key)]], says: ["opened", "look_declined", "look_declined", "look_first"],
        did: ["open opened", "picture declined"], asked: 1, sent: [], pictures: 0 },
      { what: "Stop while it is opened", stopAt: 0, turns: [[open], [look], [act(actions.key)]], says: ["not_started", "not_started", "look_first"],
        did: ["open stopped", unasked], asked: 0, sent: [], pictures: 0 },
      { what: "Stop during the first look", stopAt: 1, turns: [[open], [look], [act(actions.key)]], says: ["opened", "not_started", "look_first"],
        did: ["open opened", "picture stopped"], asked: 0, sent: [], pictures: 0 },
      { what: "Stop while the phone is asked, and a late yes", stopAt: 2, turns: [[open], [look], [act(actions.key)], [look]], says: ["opened", "looked", "not_started", "not_started"],
        did: ["open opened", "picture picture", "key stopped", unasked], asked: 1, sent: [], pictures: 1 },
      { what: "Stop during a look nobody started", stopAt: 3, turns: [[open], [look], [act(actions.key)], [look], [act(actions.key)]],
        says: ["opened", "looked", "sent", "not_started", "look_first"], did: ["open opened", "picture picture", "key applied", "picture stopped"], asked: 1, sent: ["cmd+s"], pictures: 1 },
    ];
    it.skipIf(!desktop).each(cases)("the real desktop client: $what", async c => {
      if (me) { expect((await http("DELETE", `/executor/v1/computers/${me.computerId}`)).status).toBe(200); me = undefined; }
      // What nobody starts after a Stop is waited for in full.
      if (c.stopAt !== undefined) vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "5000");
      const folder = mkdtempSync(join(tmpdir(), "whole-path-"));
      const has = (name: string) => existsSync(join(folder, name));
      const json = (name: string) => JSON.parse(readFileSync(join(folder, name), "utf8"));
      writeFileSync(join(folder, "given.json"), JSON.stringify({ url, token, ip, handle: owner.handle, ...account, kid: "whole-path", publicKey, phone: named,
        no: c.no, stopAt: c.stopAt }));
      let ended: { code: unknown; log: string } | undefined;
      execFile(desktop!, ["computer_executor::tests::whole_path::look::looks_with_the_real_platform", "--exact", "--ignored", "--nocapture"],
        { env: { PATH: process.env.PATH, HOME: folder, TMPDIR: folder, BRAAVO_WHOLE_PATH: folder }, timeout: 200_000 },
        (error, stdout, stderr) => { ended = { code: error ? error.code ?? "killed" : 0, log: stdout + stderr }; });
      const over = () => vi.waitFor(() => { if (!ended) throw new Error("still running"); }, { timeout: 30_000, interval: 100 });
      try {
        await vi.waitFor(() => { if (!has("computer.json")) throw new Error(ended?.log ?? "still running"); }, { timeout: 60_000, interval: 100 });
        const asked = person(async () => {
          if (c.stopAt === 2) {
            writeFileSync(join(folder, "asked"), "");
            await until(async () => has("stopped"));
          }
          return "APPROVED" as const;
        }, c.stopAt === 2 ? { closed: false, answered: () => undefined } : undefined);
        const a = await agent(c.turns);
        expect((await a.ended).status).toBe("COMPLETED");
        writeFileSync(join(folder, "over"), "");
        await over();
        expect(ended!.code, ended!.log).toBe(0);
        const told = json("ended.json") as { done: string[][]; asked: number; kept: string[]; sent: string[] };
        expect(a.statuses(), JSON.stringify(told)).toEqual(c.says);
        expect(told.done.map(d => d.join(" "))).toEqual(c.did);
        expect([told.asked, told.sent, told.kept.length]).toEqual([c.asked, c.sent, c.pictures]);
        // The phone is asked about the action only, never about a look.
        expect(asked.map(q => q.toolName)).toEqual(c.did.some(d => d.startsWith("key ")) ? ["run.executor.effect.v1"] : []);
        // Each picture went to one request, and what stays on the computer is that very picture.
        expect(a.carried.every(x => x.length < 2)).toBe(true);
        expect(a.carried.flat().map(b => createHash("sha256").update(Buffer.from(b, "base64")).digest("hex"))).toEqual(told.kept);
      } finally {
        vi.stubEnv("EXECUTOR_CLAIM_WAIT_MS", "60000");
        writeFileSync(join(folder, "over"), "");
        await over().catch(() => undefined);
        if (has("computer.json")) await http("DELETE", `/executor/v1/computers/${json("computer.json").computerId}`);
        rmSync(folder, { recursive: true, force: true });
      }
    }, 240_000);

    it("off, or without the owner's tick: no tool, no route, no tick to give, and actions as before", async () => {
      expect((await http("GET", scopePath())).body.looks).toBe(true);
      vi.stubEnv("COMPUTER_LOOK", "false");
      const read = (await http("GET", scopePath())).body;
      expect(read).not.toHaveProperty("looks");
      expect(JSON.stringify(read.steps)).not.toContain('"look"');
      expect((await allow({ apps: [app], window, look: true })).status).toBe(400);
      expect((await http("POST", `/executor/v1/assignments/${randomUUID()}/seen`, {})).status).toBe(404);
      await computer();
      person(() => "APPROVED");
      const off = await agent([[act(actions.key)]]);
      await off.ended;
      expect([off.offered(), off.statuses()]).toEqual([["computer_action"], ["sent"]]);
      vi.stubEnv("COMPUTER_LOOK", "true");
      expect((await allow({ apps: [app], window })).status).toBe(200);
      const without = await agent([[act(actions.key)]]);
      await without.ended;
      expect([without.offered(), without.statuses()]).toEqual([["computer_action"], ["sent"]]);
      expect((await allow({ apps: [app], window, look: true })).status).toBe(200);
    }, 180_000);
  });
});
