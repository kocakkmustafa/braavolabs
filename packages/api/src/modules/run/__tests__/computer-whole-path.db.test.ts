import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signedApproval } from "@braavo/core";
import { PrismaClient, type Prisma } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";
import { computerAction } from "../../agent/computer-step";
import { computeActionHash } from "../../approval/exact-action";
import { enrollmentInput } from "../../device-pairing/contract";
import { fingerprint, possessionInput } from "../../device-pairing/delegation-contract";

bindEnvToTestDb();

// BRA-455 BIL-02: the whole path of one supervised click, text, key or scroll with every switch ON.
// The other side talks to the real executor router over HTTP and is one of two:
// always a small executor written here from executor-contract.md, and, where
// DESKTOP_TEST_BINARY names the compiled Rust test program of the desktop repo
// (`cargo test --lib --no-run`), the real desktop client: its ignored test
// `with_the_real_platform` is started here. The phone is synthetic but signs
// really; the dispatch key exists for this test only; the screen is a
// synthetic picture and the input a counter. Nobody but the computer claims,
// fetches, settles or closes anything.
// KOD-02: one case starts from the phone's own request for one computer and goes through the real queue and worker.
const desktop = process.env.DESKTOP_TEST_BINARY;
const ready = hasTestDb && process.env.TEST_PAIRING_DATABASE_URL && process.env.TEST_REDIS_URL;

type Given = { url: string; token: string; ip: string; handle: string; tenantId: string; userId: string; kid: string;
  publicKey: string; op: Op; samePicture: boolean; phone: Record<string, string> };
// "command": the stored work of a run the phone started for this computer (KOD-02), no supervised effect.
type Op = "click" | "type" | "key" | "scroll" | "command";
// Line end, tab and a character nobody sees: the phone must get every one of them.
// In the exact form of EK2-04: only a command the phone can show may reach a computer.
const shownCommand = { remote: "docker", target: "box", command: "docker exec box true" };
const command = { kind: "computer.remote-exec", ...shownCommand, operations: [shownCommand.command] };
const values = { type: "Merhaba dünya\r\n\t\u200bson", key: "cmd+s", scroll: "0,-120", command: "" };
// Where the input goes. The Rust side of the test reads the same from its synthetic screen.
const targetOf = (op: Op) => ({ appName: "Notes", windowId: 3, windowTitle: "Shopping list",
  field: op === "scroll" ? null : { role: "text area", label: "Note" } });

// The contract's executor duties, one after the other, with no reference to
// server code but the statements to sign and verify.
async function contractExecutor(folder: string) {
  const { canonical, computerIdFor, dispatchStatement, statement, stepDigest, verifyStatement } = await import("../executor-contract");
  const { effectInputSchema } = await import("../effect-input");
  const tell = (name: string, what: unknown) => {
    writeFileSync(join(folder, "part"), JSON.stringify(what));
    renameSync(join(folder, "part"), join(folder, name)); // whole or not at all
  };
  const g = JSON.parse(readFileSync(join(folder, "given.json"), "utf8")) as Given;
  const actor = { tenantId: g.tenantId, userId: g.userId };
  const call = async (method: string, path: string, body?: unknown, handle?: string) => {
    const response = await fetch(`${g.url}/executor/v1${path}`, { method, body: body && JSON.stringify(body), headers: {
      Authorization: `Bearer ${g.token}`, "X-Forwarded-Proto": "https", "X-Forwarded-For": g.ip,
      "Content-Type": "application/json", ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}) } });
    const text = await response.text();
    return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : null };
  };
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
  const signed = async <T extends object>(b: T, text: (b: T & { issuedAtMs: number }) => string) => {
    const body = { ...b, issuedAtMs: Date.now() };
    return { ...body, signature: Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey,
      new TextEncoder().encode(text(body)))).toString("base64url") };
  };
  const poll = <T>(f: () => Promise<T | null | undefined | false>) => vi.waitFor(async () => {
    const v = await f();
    if (!v) throw new Error("not yet");
    return v;
  }, { timeout: 40_000, interval: 200 });

  const me = { computerId: computerIdFor(actor, publicKey), keyId: "contract" };
  expect((await call("POST", "/enroll", await signed({ ...me, publicKey }, b => statement.enroll(actor, b)))).status).toBe(201);
  const approved = "c".repeat(64);
  tell("computer.json", { computerId: me.computerId, pngSha256: approved, revision: 281_474_976_710_001 });
  const offer = await poll(async () => (await call("GET", "/offers")).body?.offers[0]);
  expect(offer.about.effect).toEqual(g.op === "command" ? null : { app: "com.apple.Notes", op: g.op });

  const host = { ...me, connectionId: randomUUID() };
  const { about: _about, attempt, ...rest } = offer;
  const claim = await call("POST", "/claims", { runId: offer.runId, stepId: offer.stepId,
    ...await signed(host, b => statement.claim({ ...actor, ...rest, attempt: new Date(attempt) }, b)) });
  expect(claim.status).toBe(201);
  const { assignmentId } = claim.body as { assignmentId: string };
  let sequence = 0;
  const beat = async () => (await call("POST", "/reports", await signed({ ...host, assignmentId, sequence: ++sequence, event: "running" },
    b => statement.report(actor, b)))).status;
  expect(await beat()).toBe(200);
  const beats = setInterval(() => void beat().catch(() => undefined), 5_000);
  try {
    // One request id, repeated until the server has dispatched the effect.
    const request = { surface: "desktop", requestId: randomUUID(), ...g.phone };
    const ask = (more = {}) => call("POST", `/assignments/${assignmentId}/grant`, { ...request, ...more }, g.handle);
    if (g.op === "click" || g.op === "command") await poll(async () => (await ask()).status === 201);
    else {
      // A host that cannot show the text is told so, and nobody is asked.
      expect((await poll(async () => { const r = await ask(); return r.body?.error === "update_required" && r; })).status).toBe(409);
      const sent = await poll(async () => { const r = await ask({ target: targetOf(g.op) }); return r.status === 201 && r.body; });
      expect(sent.review).toMatchObject({ op: g.op, value: values[g.op], target: targetOf(g.op) });
    }
    const work = await poll(async () => {
      const { issuedAtMs, ...query } = await signed(host, b => statement.fetch(actor, { ...b, assignmentId }));
      const r = await call("GET", `/assignments/${assignmentId}/effect?` + new URLSearchParams({ ...query, issuedAtMs: String(issuedAtMs) }));
      return r.status === 200 && r.body;
    });
    // Nothing is done on the word of the server alone.
    const { proof, grant, step } = work;
    expect([proof.version, proof.kid, proof.stepDigest]).toEqual([2, g.kid, stepDigest(step)]);
    expect(await verifyStatement(g.publicKey, proof.signature, dispatchStatement(actor, { ...work, ...proof,
      grantApprovalId: grant.approvalId, startWithinMs: grant.startWithinMs })), canonical(step)).toBe(true);
    const input = g.op === "command" ? null : effectInputSchema.parse(step.input);
    if (!input) expect(step.input).toEqual(command);
    // The picture, or for the others the place, must still be the approved one.
    const clicks = (g.op === "click" && input ? input.pngSha256 === (g.samePicture ? approved : "d".repeat(64)) : g.samePicture) ? 1 : 0;
    const settled = await call("POST", "/settlements", await signed({ ...host, effectId: work.effectId as string,
      outcome: clicks ? "succeeded" : "failed", resultHash: "a".repeat(64) },
    b => statement.settle(actor, { ...b, assignmentId, effectHash: work.effectHash })));
    const forgotten = await call("DELETE", `/computers/${me.computerId}`);
    tell("ended.json", { outcome: clicks ? "applied" : "failed", confirmed: settled.status === 200, clicks, forgotten: forgotten.status === 200 });
  } finally {
    clearInterval(beats);
  }
}

const cases = [
  ["clicks once what the phone saw", "click", true, "applied", "succeeded", 1],
  ["does not click when the computer has another picture", "click", false, "failed", "failed", 0],
  ["types once what the person read", "type", true, "applied", "succeeded", 1],
  ["does not type when another window is in front", "type", false, "failed", "failed", 0],
  ["presses the keys the person read", "key", true, "applied", "succeeded", 1],
  ["scrolls where the person read", "scroll", true, "applied", "succeeded", 1],
  ["does once the stored work of a run the phone started for this computer", "command", true, "applied", "succeeded", 1],
] as const;
describe.each([["an executor written from the contract", false], ["the real desktop client", true]] as const)("%s", (_side, real) => {
it.skipIf(!ready || (real && !desktop)).each(cases.filter(([, op]) => !real || op !== "command"))("%s", async (_name, op, samePicture, outcome, status, clicks) => {
  vi.resetModules(); // the pairing authority is set once per server process
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
    "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS"]) vi.stubEnv(key, "true");
  vi.stubEnv("COMPUTER_TARGET", String(op === "command"));
  const dispatchKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  vi.stubEnv("EXECUTOR_DISPATCH_KEY", Buffer.from(await crypto.subtle.exportKey("pkcs8", dispatchKey.privateKey)).toString("base64url"));
  vi.stubEnv("EXECUTOR_DISPATCH_KID", "whole-path");
  const db = makeClient();
  // The setup does the phone's work in one transaction; a busy machine needs more than the default 5 s for it.
  const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL,
    transactionOptions: { maxWait: 20_000, timeout: 30_000 } });
  const folder = mkdtempSync(join(tmpdir(), "whole-path-"));
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "bil02w");
  const { redis } = await import("../../../lib/redis");
  const { errorHandler } = await import("../../../middleware/error");
  const { hashPassword } = await import("../../auth/password-hash");
  const auth = await import("../../auth/pairing-sessions");
  const { authRouter } = await import("../../auth/auth.router");
  const { pairingRouter } = await import("../../device-pairing/router");
  const { capturePairingHandle } = await import("../../device-pairing/handle");
  const { executorRouter } = await import("../executor.router");
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(capturePairingHandle);
  app.use(express.json());
  app.use("/auth", authRouter);
  app.use("/device-pairing/v1", pairingRouter(protocol, (action) => db.$transaction(action)));
  app.use("/executor/v1", executorRouter());
  let stopWorker: (() => Promise<void>) | undefined;
  if (op === "command") {
    app.use("/pipelines", (await import("../../pipeline/router")).pipelineRouter);
    app.use("/runs", (await import("../router")).runRouter);
  }
  app.use(errorHandler);
  const ip = `2001:db8::${tenantId.slice(0, 8).replace(/(.{4})/, "$1:")}`;
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const userId = randomUUID();
    const account = { tenantId, userId };
    const password = randomUUID();
    await db.user.create({ data: { tenantId, id: userId, role: "ADMIN", email: userId + "@example.invalid",
      emailVerifiedAt: new Date(), passwordHash: await hashPassword(password, 4) } });
    await db.companyMember.create({ data: { tenantId, companyId, userId } });
    const token = jwt.sign({ tenantId, userId, role: "ADMIN" }, process.env.JWT_SECRET!);
    const post = async (path: string, handle: string, body: unknown, want = 200) => {
      const response = await fetch(url + path, { method: "POST", body: JSON.stringify(body), headers: {
        "X-Forwarded-For": ip, "X-Forwarded-Proto": "https", "Content-Type": "application/json", Authorization: "Bearer " + token,
        ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}) } });
      expect(response.status, path).toBe(want);
      return response.json() as Promise<Record<string, string>>;
    };

    // One phone, paired through the real routes (G16).
    auth.configurePairingSessions((action) => db.$transaction(action));
    const session = async (side: "phone" | "owner") => {
      const { handle } = await post("/auth/pairing-session", "", { side, password }, 201);
      const { id } = await db.pairingSession.findFirstOrThrow({ where: { ...account, side }, select: { id: true } });
      return { handle, scope: { ...account, sessionId: id } };
    };
    const owner = await session("owner");
    const phone = await session("phone");
    const pair = (path: string, side: typeof owner, body: unknown) => post("/device-pairing/v1/" + path, side.handle, body);
    const { qrText } = await pair("issue", owner, {});
    const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
    const phoneKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", phoneKey.publicKey)).toString("hex");
    const sign = async (message: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
      phoneKey.privateKey, new TextEncoder().encode(message))).toString("base64url");
    const device = { deviceId: randomUUID(), keyId: randomUUID() };
    const { intentId } = await pair("delegation/begin", phone, { ...device, publicKey, qrText });
    await pair("delegation/prove", phone, { intentId, signature: await sign(possessionInput(intentId, challengeHash, { ...device, publicKey })) });
    await pair("delegation/review", owner, { challengeHash });
    await pair("delegation/decide", owner, { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey), password });
    await pair("enroll", phone, { ...device, confirmed: true, qrText,
      signature: await sign(enrollmentInput(owner.scope, challengeHash, device)) });

    const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { createRedisRegistryStore } = await import("../../relay/registry-store");
    const { issuePairedGrant, pairedOutbox, readPairedReview, commitPairedDecision } = await import("../../../lib/paired-outbox");
    const { runStepOnComputer } = await import("../executor-worker");
    const { configureCredentialExecutor } = await import("../../../lib/device-credential-store");
    const transaction: AuthorityTransaction = (work) => pairing.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return work(tx);
    });
    configureCredentialExecutor(transaction);
    const asTenant = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => runWithTenant(tenantId, () => transaction(work));
    const relaySessionId = randomUUID();
    await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "desktop",
      status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");

    // What the phone does with a review it was sent: show it, sign yes.
    const approve = async (approvalId: string, tool: string, shown?: unknown) => {
      const review = (await asTenant((tx) => readPairedReview(tx, phone.scope, approvalId)))!;
      expect(review.action.toolName).toBe(tool);
      expect((review.action.input as { review?: unknown }).review).toEqual(shown);
      const row = await db.pairedApproval.findUniqueOrThrow({ where: { approvalId } });
      const payload = { ...owner.scope, deviceId: review.deviceId, keyId: review.keyId, nonce: review.nonce, approvalId,
        decision: "APPROVED", runId: row.runId, actionHash: row.actionHash, actionId: row.localActionId,
        expiresAtMs: review.binding.expiresAt.getTime() };
      const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload,
        signature: await sign(signedApproval.signingInput(payload)!) };
      const decide = (screen?: boolean) => asTenant((tx) => commitPairedDecision(tx, phone.scope, approvalId, "APPROVED", envelope, screen));
      const needs = shown !== undefined || tool === "computer.click.v1";
      if (needs) expect(await decide()).toBe(false); // the yes of a phone that cannot show it
      expect(await decide(needs)).toBe(true);
    };

    // The desktop starts, enrolls itself and says which computer it is and
    // which picture the phone is shown.
    const raw = Buffer.from(await crypto.subtle.exportKey("raw", dispatchKey.publicKey)).toString("hex");
    writeFileSync(join(folder, "given.json"), JSON.stringify({ url, token, ip, handle: owner.handle, ...account, kid: "whole-path",
      publicKey: raw, op, samePicture, phone: { relaySessionId, ...device, challengeHash } }));
    let ended: { code: unknown; log: string } | undefined;
    if (!real) contractExecutor(folder).then(() => { ended = { code: 0, log: "1 passed" }; },
      (error: Error) => { ended = { code: 1, log: String(error.stack) }; });
    else execFile(desktop!, ["computer_executor::tests::whole_path::with_the_real_platform", "--exact", "--ignored", "--nocapture"],
      { env: { PATH: process.env.PATH, HOME: folder, TMPDIR: folder, BRAAVO_WHOLE_PATH: folder }, timeout: 100_000 },
      (error, stdout, stderr) => { ended = { code: error ? error.code ?? "killed" : 0, log: stdout + stderr }; });
    const told = async <T>(name: string): Promise<T> => {
      const file = join(folder, name);
      await vi.waitFor(() => { if (!existsSync(file)) throw new Error(`no ${name}: ${ended?.log ?? "still running"}`); },
        { timeout: 60_000, interval: 100 });
      return JSON.parse(readFileSync(file, "utf8")) as T;
    };
    const computer = await told<{ computerId: string; pngSha256: string; revision: number }>("computer.json");

    // KOD-02: the phone reads the list, names the computer, starts the task for it and nothing else; the real worker runs it.
    const fromPhone = async () => {
      const ask = async (method: string, path: string, body?: unknown) => {
        const response = await fetch(url + path, { method, body: body && JSON.stringify(body), headers: {
          "Content-Type": "application/json", Authorization: "Bearer " + token } });
        const text = await response.text();
        expect(response.ok, path + text).toBe(true);
        return JSON.parse(text);
      };
      const step = { name: "write", agentRole: "worker", order: 0, config: { executionHost: "computer", input: command } };
      await db.agent.create({ data: { companyId, name: "Worker", role: "worker", systemPrompt: "t", tools: [] } });
      await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [step] } });
      const release = await acquireRealQueueLock(process.env.TEST_REDIS_URL!);
      const { initPipelineRunner } = await import("../../pipeline/runner");
      const { closeWorkers } = await import("../../../lib/queue");
      stopWorker = async () => { await closeWorkers().catch(() => undefined); await release(); };
      initPipelineRunner();
      const [listed] = (await ask("GET", "/executor/v1/computers")).computers;
      expect(listed).toMatchObject({ computerId: computer.computerId, name: null, revoked: false });
      expect((await ask("PATCH", `/executor/v1/computers/${listed.computerId}`, { name: "Desk" })).name).toBe("Desk");
      const { computerTask, computerWork } = await ask("GET", `/pipelines/${pipelineId}`);
      expect([computerTask, JSON.parse(computerWork.text)]).toEqual([true, command]);
      const { id, targetComputerId } = await ask("POST", `/pipelines/${pipelineId}/run-on-computer`,
        { targetComputerId: listed.computerId, workHash: computerWork.hash, budget: { maxUsd: 1 } });
      expect(targetComputerId).toBe(computer.computerId);
      return vi.waitFor(async () => {
        const run = await ask("GET", `/runs/${id}`);
        if (!["COMPLETED", "FAILED"].includes(run.status)) throw new Error("still " + run.status);
        expect(run).toMatchObject({ status: "COMPLETED", targetComputerId: computer.computerId, input: command });
        const executed = run.steps[0].output.executor;
        expect(executed.computer).toBe(computer.computerId.slice(-12));
        return { status: "succeeded", computerId: computer.computerId };
      }, { timeout: 90_000, interval: 200 });
    };
    const point = op === "scroll" ? { x: 3, y: 4 } : { x: null, y: null };
    // Everything else starts from rows, as before.
    const fromRows = async () => {
    const data = { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId };
    const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, account, companyId));
    // The phone approves that exact click, and only then the step is written.
    const approvedClick = async () => {
      const clickRun = randomUUID();
      await db.run.create({ data: { ...data, id: clickRun, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
        deadline: new Date(Date.now() + 120_000) } });
      const at = Date.now();
      const action = computerAction(tenantId, clickRun, { op: "click", relaySessionId, localTaskId: "look", localActionId: "act-click",
        computerSessionId: "control-1", bundleId: "com.apple.Notes", windowId: 3, revision: computer.revision,
        assignment: { computerId: computer.computerId, connectionId: randomUUID(), sessionId, runId: clickRun, stepId: "look",
          attemptMs: at, revision: 1 },
        pngSha256: computer.pngSha256, pointsWidth: 64, pointsHeight: 48, x: 3, y: 4, capturedAtMs: at, expiresAtMs: at + 60_000 });
      const actionHash = computeActionHash(action);
      const approvalId = await asTenant(async (tx) => {
        const id = await issuePairedGrant((work) => work(tx), async () => ({ action, description: "Supervised computer click",
          original: { tenantId, runId: clickRun, companyId, pipelineId, recipientUserId: userId, surface: "desktop", relaySessionId,
            localTaskId: "look", localActionId: "act-click", publicKey, ownerSessionId: owner.scope.sessionId,
            phoneSessionId: phone.scope.sessionId, actionHash } }));
        const row = await pairedOutbox(transaction).lock(tx, owner.scope, { side: "owner", relaySessionId, localActionId: "act-click" });
        expect(await pairedOutbox(transaction).claimAndEnqueue(tx, row!, { kind: "approval", id: id! })).toBe(true);
        return id!;
      });
      await approve(approvalId, "computer.click.v1");
      // The desktop clicks only for the question it asked; here this test asked it.
      writeFileSync(join(folder, "approval"), approvalId);
      return { approvalId, actionHash, x: 3, y: 4, value: String(computer.revision), pngSha256: computer.pngSha256 };
    };
    // Everything else is read in the execution grant: the step names no other approval.
    const input = { kind: "computer.effect", v: 2, app: "com.apple.Notes", op,
      ...(op === "click" ? await approvedClick() : { approvalId: null, actionHash: null, ...point, value: values[op], pngSha256: null }) };
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "write", order: 0, config: { executionHost: "computer" } }] } });
    const run = await db.$transaction(async (tx) => {
      await joinWorkSession(tx, account, companyId, sessionId);
      return tx.run.create({ data: { ...data, trigger: "manual", status: "PENDING" } });
    });
    await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
    const attempt = new Date();
    const { id: stepId } = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "write", reasoning: "test",
      status: "RUNNING", startedAt: attempt, input } });

    // From here the desktop is on its own. The run waits for it as in production ...
    return { worked: runStepOnComputer({ ...account, runId: run.id, stepId, attempt }, { claimMs: 40_000, settleMs: 60_000, pollMs: 100 }) };
    };
    const { worked } = op === "command" ? { worked: fromPhone() } : await fromRows();
    worked.catch(() => undefined); // reported where it is awaited
    // ... and the phone gets the execution grant the desktop asked for. Nothing was consumed before the yes.
    const grant = await vi.waitFor(async () => {
      const row = await db.pairedApproval.findFirst({ where: { tenantId, runId: { startsWith: "pex_" } }, select: { approvalId: true } });
      if (!row) throw new Error(`no execution grant asked: ${ended?.log ?? "still running"}`);
      return row.approvalId;
    }, { timeout: 45_000, interval: 100 });
    expect((await db.approval.findUniqueOrThrow({ where: { id: grant } })).consumedAt).toBeNull();
    expect(await db.executionEffect.count({ where: { tenantId, settledAt: { not: null } } })).toBe(0);
    await approve(grant, "run.executor.effect.v1", op === "click" ? undefined
      : op === "command" ? { kind: "computer.command.v1", ...shownCommand } : { kind: "computer.input.v1", app: "com.apple.Notes", op,
      value: values[op], ...point, target: targetOf(op) });

    expect(await told("ended.json")).toEqual({ outcome, confirmed: true, clicks, forgotten: true });
    expect(await worked).toMatchObject({ status, computerId: computer.computerId });
    await vi.waitFor(() => expect(ended).toBeDefined(), { timeout: 20_000 });
    expect(ended!.code, ended!.log).toBe(0);
    expect(ended!.log).toContain("1 passed");
    // One effect, settled once, under the one consumed grant; the forgotten computer can claim no more.
    expect(await db.executionEffect.findMany({ where: { tenantId }, select: { outcome: true } })).toEqual([{ outcome: status }]);
    expect((await db.$queryRaw<{ id: string }[]>`SELECT approval_id AS id FROM execution_grant_consumptions
      WHERE tenant_id = ${tenantId}`).map(r => r.id)).toEqual([grant]);
    expect((await db.approval.findUniqueOrThrow({ where: { id: grant } })).consumedAt).toEqual(expect.any(Date));
    const { computerOffers } = await import("../executor-worker");
    expect(await computerOffers(account)).toEqual([]);
  } finally {
    await stopWorker?.();
    server.close();
    rmSync(folder, { recursive: true, force: true });
    await db.approval.deleteMany({ where: { tenantId } });
    await dropTenants(db, [tenantId]);
    await Promise.all([pairing.$disconnect(), db.$disconnect()]);
    vi.unstubAllEnvs();
  }
}, 150_000);
});
