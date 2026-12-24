/**
 * KOD-02 / MOB-06 on real Postgres, through the real routes: the list and the names of a person's computers, a launch for one of
 * them, and who may take it. The queue is a counter; the whole path with the real worker and the phone's grant is in
 * computer-whole-path.db.test.ts. Runs as the schema owner and as aicos_app.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

const enqueued = vi.hoisted(() => vi.fn(async (_id: string) => "job"));
vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../pipeline/runner", async original => ({ ...await original<typeof import("../../pipeline/runner")>(), enqueueRun: enqueued }));
vi.mock("../../../lib/runEvents", async original => ({
  ...await original<typeof import("../../../lib/runEvents")>(), publishRunEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
const loop = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", async original => ({
  ...await original<typeof import("../../agent/claude")>(), runAgentLoop: (...a: unknown[]) => loop(...a),
}));
bindEnvToTestDb();

const SWITCHES = ["WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS", "COMPUTER_TARGET"];
const input = { kind: "computer.remote-exec", command: "ls" };
const STEP = { name: "write", agentRole: "worker", order: 0, config: { executionHost: "computer", input } };
type Person = { tenantId: string; userId: string };
type Computer = Awaited<ReturnType<typeof computer>>;
type Json = Record<string, any>;

async function computer(owner: Person) {
  const x = await import("../executor-dispatch");
  const c = await import("../executor-contract");
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  const sign = async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.privateKey,
    new TextEncoder().encode(text))).toString("base64url");
  const me = { computerId: c.computerIdFor(owner, publicKey), keyId: "desk-" + publicKey.slice(-6) };
  const body = { ...me, publicKey, issuedAtMs: Date.now() };
  expect(await x.enrollExecutor(owner, { ...body, signature: await sign(c.statement.enroll(owner, body)) })).toEqual(me);
  return { ...me, connectionId: randomUUID(), sign };
}

describe.skipIf(!hasTestDb)("a run for one named computer", { timeout: 60_000 }, () => {
  let db: PrismaClient;
  let seed: Seed;
  let foreign: Seed;
  let owner: Person;
  let colleague: Person;
  let stranger: Person;
  let mine: Computer;
  let second: Computer;
  let theirs: Computer;
  let server: Server;
  let base: string;
  let workHash: string;

  const person = async (s: Seed, role: "OWNER" | "ADMIN" | "MEMBER" = "OWNER", emailVerifiedAt: Date | null = new Date()) => {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: s.tenantId, role, email: userId + "@example.invalid", emailVerifiedAt } });
    await db.companyMember.create({ data: { tenantId: s.tenantId, companyId: s.companyId, userId, role: "OWNER" } });
    return { tenantId: s.tenantId, userId };
  };
  const call = async (who: Person, method: string, path: string, body?: unknown, role = "OWNER") => {
    const response = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + jwt.sign({ ...who, role }, process.env.JWT_SECRET!) } });
    const text = await response.text();
    return { status: response.status, cache: response.headers.get("cache-control"), body: (text.startsWith("{") ? JSON.parse(text) : {}) as Json };
  };
  const launch = (computerId: unknown, who = owner, more: Json = {}) =>
    call(who, "POST", `/pipelines/${seed.pipelineId}/run-on-computer`, { targetComputerId: computerId, workHash, ...more });
  const setSteps = (steps: unknown[], more = {}) => db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: steps as never, ...more } });
  const counts = async () => ({ runs: await db.run.count({ where: { tenantId: seed.tenantId } }),
    sessions: await db.workSession.count({ where: { tenantId: seed.tenantId } }),
    meter: (await db.usageMeter.findMany({ where: { tenantId: seed.tenantId } })).map(m => String(m.value)) });
  /** The worker's part, up to the wait for a computer. */
  const begin = async (runId: string) => {
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
    return db.runStep.create({ data: { runId, stepIndex: 0, name: STEP.name, reasoning: "test", status: "RUNNING", startedAt: new Date(), input: run.input as never } });
  };
  const claim = async (by: Computer, runId: string) => {
    const { statement } = await import("../executor-contract");
    const offer = (await call(owner, "GET", `/executor/v1/offers?runId=${runId}`)).body.offers[0];
    if (!offer) return { status: 0, body: {} as Json };
    const { about: _about, attempt, ...rest } = offer;
    const body = { computerId: by.computerId, keyId: by.keyId, connectionId: by.connectionId, issuedAtMs: Date.now() };
    return call(owner, "POST", "/executor/v1/claims", { runId, stepId: offer.stepId, ...body,
      signature: await by.sign(statement.claim({ ...owner, ...rest, attempt: new Date(attempt) }, body)) });
  };

  beforeAll(async () => {
    for (const name of SWITCHES) vi.stubEnv(name, "true");
    db = makeClient();
    seed = await seedTenant(db, "kod02");
    foreign = await seedTenant(db, "kod02x");
    [owner, colleague, stranger] = [await person(seed), await person(seed), await person(foreign)];
    await db.agent.create({ data: { companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "t", tools: [] } });
    [mine, second, theirs] = [await computer(owner), await computer(owner), await computer(colleague)];
    const { pipelineRouter } = await import("../../pipeline/router");
    const { runRouter } = await import("../router");
    const { executorRouter } = await import("../executor.router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use("/executor/v1", executorRouter());
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId, foreign.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    for (const name of SWITCHES) vi.stubEnv(name, "true");
    enqueued.mockClear();
    loop.mockReset();
    await setSteps([STEP], { pipelineType: "SEQUENTIAL" });
    workHash = (await call(owner, "GET", `/pipelines/${seed.pipelineId}`)).body.computerWork?.hash;
  });

  it("lists a person's own live computers and lets only that person name them", async () => {
    const gone = await computer(owner);
    expect((await call(owner, "DELETE", `/executor/v1/computers/${gone.computerId}`)).status).toBe(200);
    const list = await call(owner, "GET", "/executor/v1/computers");
    expect(list.cache).toBe("private, no-store");
    expect(list.body.truncated).toBe(false);
    expect(new Set(list.body.computers.map((c: Json) => c.computerId))).toEqual(new Set([mine.computerId, second.computerId]));
    expect(list.body.computers[0]).toEqual({ computerId: expect.any(String), name: null, app: null, enrolledAt: expect.any(String), revoked: false });
    expect((await call(stranger, "GET", "/executor/v1/computers")).body.computers).toEqual([]);

    const path = `/executor/v1/computers/${mine.computerId}`;
    expect((await call(owner, "PATCH", path, { name: "  Çalışma Mac'i  " })).body).toMatchObject({ computerId: mine.computerId, name: "Çalışma Mac'i" });
    for (const name of ["", "   ", "a".repeat(65), "a\nb", "a‮b", "a b", "​", "...", 5, undefined]) {
      expect((await call(owner, "PATCH", path, { name })).status, JSON.stringify(name)).toBe(409);
    }
    expect((await call(owner, "PATCH", path, { name: "ok", computerId: second.computerId })).status).toBe(409);
    for (const who of [colleague, stranger]) expect((await call(who, "PATCH", path, { name: "Mine" })).status).toBe(409);
    expect((await call(owner, "PATCH", `/executor/v1/computers/${gone.computerId}`, { name: "Old" })).status).toBe(409);
    expect((await call(owner, "PATCH", path, { name: "💻".repeat(63) + "a" })).status).toBe(200); // 64 characters, 127 UTF-16 units
    expect((await call(owner, "GET", "/executor/v1/computers")).body.computers.find((c: Json) => c.computerId === mine.computerId).name)
      .toBe("💻".repeat(63) + "a");
    expect((await call(owner, "PATCH", path, { name: null })).body.name).toBeNull();
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "executor.rename" } })).toBe(3);
  });

  it("starts the stored work for the chosen computer, and no other computer can take it", async () => {
    const at = await counts();
    expect((await call(owner, "GET", `/pipelines/${seed.pipelineId}`)).body.computerTask).toBe(true);
    const started = await launch(mine.computerId, owner, { budget: { maxUsd: 1 } });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body).toMatchObject({ targetComputerId: mine.computerId, status: "PENDING" });
    const runId = started.body.id as string;
    expect(enqueued.mock.calls).toEqual([[runId]]);
    const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
    expect(run).toMatchObject({ targetComputerId: mine.computerId, ownerUserId: owner.userId, input, jobBudget: { maxUsd: 1 } });
    expect((await counts()).sessions).toBe(at.sessions + 1);
    expect(await db.workSessionRun.count({ where: { runId, tenantId: seed.tenantId } })).toBe(1);

    const detail = await call(owner, "GET", `/runs/${runId}`);
    expect([detail.body.targetComputerId, detail.cache]).toEqual([mine.computerId, "private, no-store"]);
    expect((await call(colleague, "GET", `/runs/${runId}`)).body).not.toHaveProperty("targetComputerId");

    await begin(runId);
    expect(await claim(second, runId)).toMatchObject({ status: 409 });
    expect(await db.executionAssignment.count({ where: { runId } })).toBe(0);
    expect(await claim(mine, runId)).toMatchObject({ status: 201 });
    expect(await db.executionAssignment.findMany({ where: { runId }, select: { computerId: true } })).toEqual([{ computerId: mine.computerId }]);
  });

  it("starts only the work the person read, also when it changes while the launch waits", async () => {
    const at = await counts();
    const changed = { ...STEP, config: { executionHost: "computer", input: { ...input, command: "rm -r x" } } };
    for (const more of [{ workHash: undefined }, { workHash: "0".repeat(64) }]) {
      const answer = await launch(mine.computerId, owner, more);
      expect([answer.status, answer.body.code]).toEqual([409, "COMPUTER_TASK_CHANGED"]);
    }
    // The launch has read the old work and waits for the row that a colleague is changing.
    let waiting!: ReturnType<typeof launch>;
    await db.$transaction(async tx => {
      await tx.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [changed] as never } });
      waiting = launch(mine.computerId);
      await vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR NO KEY UPDATE OF p%'`;
        expect(n).toBeGreaterThan(0);
      }, { timeout: 20_000, interval: 50 });
    }, { timeout: 30_000 });
    const answer = await waiting;
    expect([answer.status, answer.body.code]).toEqual([409, "COMPUTER_TASK_CHANGED"]);
    expect(await counts()).toEqual(at);
    expect(enqueued).not.toHaveBeenCalled();
  });

  it("has no other way to start such a task, and only its owner starts it again", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    const at = await counts();
    const { changeWorkSession } = await import("../../../lib/work-session");
    for (const body of [{}, { input: { kind: "computer.remote-exec", command: "rm" } }]) {
      const answer = await call(owner, "POST", `/pipelines/${seed.pipelineId}/run`, body);
      expect([answer.status, answer.body.code]).toEqual([409, "COMPUTER_REQUIRED"]);
    }
    expect(await counts()).toEqual(at);
    const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, owner, seed.companyId));
    expect((await call(owner, "POST", `/pipelines/${seed.pipelineId}/run`, { workSessionId: sessionId })).status).toBe(409);

    const { body } = await launch(mine.computerId);
    await db.run.update({ where: { id: body.id }, data: { status: "FAILED", state: "FAILED" } });
    const refused = await call(colleague, "POST", `/runs/${body.id}/retry`);
    expect([refused.status, refused.body.code]).toEqual([409, "RUN_HAS_COMPUTER"]);
    expect((await call(owner, "POST", `/runs/${body.id}/retry`)).status).toBe(200);
    await db.run.update({ where: { id: body.id }, data: { status: "PAUSED", state: "PAUSED" } });
    expect((await call(colleague, "POST", `/runs/${body.id}/resume`)).body.code).toBe("RUN_HAS_COMPUTER");
    // A takeover is a start too. Neither half leaves anything behind.
    expect((await call(colleague, "POST", `/runs/${body.id}/handoff`)).body.code).toBe("RUN_HAS_COMPUTER");
    expect((await call(colleague, "POST", `/runs/${body.id}/continue`, { provider: "ANTHROPIC" })).body.code).toBe("RUN_HAS_COMPUTER");
    expect(await db.handoffLedger.count({ where: { runId: body.id } })).toBe(0);
    expect((await db.run.findUniqueOrThrow({ where: { id: body.id } })).status).toBe("PAUSED");
    expect((await call(owner, "POST", `/runs/${body.id}/resume`)).status).toBe(200);
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "");
  });

  it("two names at the same moment end as an answer, never as a fault", async () => {
    const answers = await Promise.all(["A1", "B2", "C3", "D4"].map(name => call(owner, "PATCH", `/executor/v1/computers/${second.computerId}`, { name })));
    for (const { status } of answers) expect([200, 409]).toContain(status);
    expect(answers.some(a => a.status === 200)).toBe(true);
  });

  it("joins the session the caller names instead of opening one", async () => {
    const { changeWorkSession } = await import("../../../lib/work-session");
    const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, owner, seed.companyId));
    const at = await counts();
    const started = await launch(mine.computerId, owner, { workSessionId: sessionId });
    expect(started.status).toBe(201);
    expect((await counts()).sessions).toBe(at.sessions);
    expect((await db.workSessionRun.findFirstOrThrow({ where: { runId: started.body.id } })).sessionId).toBe(sessionId);
  });

  it("writes nothing for a computer that is revoked, foreign or unknown, or for a person who may not", async () => {
    const revoked = await computer(owner);
    await call(owner, "DELETE", `/executor/v1/computers/${revoked.computerId}`);
    const unverified = await person(seed, "OWNER", null);
    const member = await person(seed, "MEMBER");
    const at = await counts();
    for (const id of [revoked.computerId, theirs.computerId, randomUUID()]) {
      const answer = await launch(id);
      expect([answer.status, answer.body.code]).toEqual([409, "COMPUTER_UNAVAILABLE"]);
    }
    for (const who of [unverified, member]) {
      const answer = await launch(mine.computerId, who);
      expect([answer.status, answer.body.code]).toEqual([403, "COMPUTER_OWNER_REQUIRED"]);
    }
    expect((await launch(mine.computerId, stranger)).status).toBe(404);
    expect((await launch(mine.computerId, owner, { input: { kind: "computer.remote-exec", command: "rm" } })).status).toBe(400);
    expect((await launch("PC")).status).toBe(400);
    expect((await launch(mine.computerId, owner, { pairedStep: {} })).status).toBe(409);
    for (const steps of [[{ ...STEP, config: {} }], [STEP, { ...STEP, name: "b", order: 1 }], [{ ...STEP, config: { executionHost: "computer" } }]]) {
      await setSteps(steps);
      expect((await launch(mine.computerId)).body.code).toBe("COMPUTER_TASK_REQUIRED");
    }
    await setSteps([STEP]);
    await db.company.update({ where: { id: seed.companyId }, data: { status: "DRAFT" } });
    expect((await launch(mine.computerId)).body.code).toBe("COMPANY_NOT_ACTIVE");
    await db.company.update({ where: { id: seed.companyId }, data: { status: "ACTIVE" } });
    expect(await counts()).toEqual(at);
    expect(enqueued).not.toHaveBeenCalled();
  });

  it("a computer revoked after the launch cannot take the run, and nobody else can", async () => {
    const lost = await computer(owner);
    const { body } = await launch(lost.computerId);
    await begin(body.id);
    await call(owner, "DELETE", `/executor/v1/computers/${lost.computerId}`);
    for (const by of [lost, mine]) expect((await claim(by, body.id)).status).toBe(409);
    expect(await db.executionAssignment.count({ where: { runId: body.id } })).toBe(0);
  });

  it("a revoke and a launch at the same moment leave no run for a revoked computer that the launch did not see live", async () => {
    for (let i = 0; i < 5; i++) {
      const racing = await computer(owner);
      const [started] = await Promise.all([launch(racing.computerId), call(owner, "DELETE", `/executor/v1/computers/${racing.computerId}`)]);
      expect([201, 409]).toContain(started.status);
      expect(await db.run.count({ where: { targetComputerId: racing.computerId } })).toBe(started.status === 201 ? 1 : 0);
    }
  });

  it("the server never does the work itself, and the run keeps its owner", async () => {
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { executeStep } = await import("../../pipeline/executor");
    const { body } = await launch(mine.computerId);
    await db.run.update({ where: { id: body.id }, data: { status: "RUNNING" } });
    const server = { ...STEP, config: {} };
    await setSteps([server]);
    // Off as well: the run was started for a computer.
    vi.stubEnv("COMPUTER_TARGET", "false");
    const result = await runWithTenant(seed.tenantId, () => executeStep(body.id, server, 0, input));
    expect(result).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/not run on the server/) });
    expect(loop).not.toHaveBeenCalled();

    const { assignRunOwner } = await import("../delivery");
    const admin = { ...owner, role: "OWNER" };
    for (const next of [colleague.userId, null]) {
      await expect(runWithTenant(seed.tenantId, () => assignRunOwner(admin, body.id, next))).rejects.toMatchObject({ statusCode: 409, code: "RUN_HAS_COMPUTER" });
    }
    expect((await db.run.findUniqueOrThrow({ where: { id: body.id } })).ownerUserId).toBe(owner.userId);
  });

  it("writes a code job that this launch starts, in one's own company only", async () => {
    const job = { companyId: seed.companyId, name: "Unit tests", remote: "docker", target: "web", template: "npm-test", folder: "app" };
    const path = "/pipelines/code-jobs";
    expect((await call(owner, "GET", path + "/templates")).body.templates.map((one: Json) => one.id)).toContain("npm-test");
    const made = await call(owner, "POST", path, job);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(await db.pipeline.findUniqueOrThrow({ where: { id: made.body.id } })).toMatchObject({ companyId: seed.companyId, trigger: "MANUAL", schedule: null,
      steps: [{ agentRole: "worker", config: { executionHost: "computer", input: { command: "docker exec web npm --prefix app test" } } }] });
    expect((await call(owner, "GET", `/pipelines/${made.body.id}`)).body).toMatchObject({ computerTask: true, computerWork: made.body.computerWork });
    expect(await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, resourceId: made.body.id } })).toMatchObject({ actor: owner.userId, action: "pipeline.create" });
    const started = await call(owner, "POST", `/pipelines/${made.body.id}/run-on-computer`, { targetComputerId: mine.computerId, workHash: made.body.computerWork.hash });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect((await db.run.findUniqueOrThrow({ where: { id: started.body.id } })).input).toMatchObject({ kind: "computer.remote-exec", target: "web" });

    const all = () => db.pipeline.count({ where: { company: { tenantId: { in: [seed.tenantId, foreign.tenantId] } } } });
    const before = await all();
    expect((await fetch(base + path + "/templates")).status).toBe(401);
    expect((await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(job) })).status).toBe(401);
    expect((await call(stranger, "POST", path, job)).status).toBe(404);
    const outside = await person(seed, "ADMIN");
    await db.companyMember.deleteMany({ where: { companyId: seed.companyId, userId: outside.userId } });
    expect((await call(outside, "POST", path, job, "ADMIN")).status).toBe(404); // same tenant, not a member of this company
    expect(await call(stranger, "POST", path, { ...job, companyId: foreign.companyId })).toMatchObject({ status: 409, body: { code: "CODE_JOB_AGENT" } });
    expect(await call(owner, "POST", path, { ...job, template: "own", folder: undefined, command: "a | b" })).toMatchObject({ status: 422, body: { code: "CODE_JOB_COMMAND" } });
    expect((await call(owner, "POST", path, { ...job, target: "-v" })).status).toBe(400);
    vi.stubEnv("COMPUTER_TARGET", "");
    expect((await call(owner, "GET", path + "/templates")).status).toBe(404);
    expect((await call(owner, "POST", path, job)).status).toBe(404);
    expect(await all()).toBe(before);
  });

  it("is not there while the switch is off, and the ordinary start refuses a target instead of dropping it", async () => {
    const path = `/pipelines/${seed.pipelineId}`;
    const refused = await call(owner, "POST", path + "/run", { targetComputerId: mine.computerId });
    expect(refused.status).toBe(409);
    vi.stubEnv("COMPUTER_TARGET", "");
    const at = await counts();
    expect((await launch(mine.computerId)).status).toBe(404);
    expect((await call(owner, "GET", "/executor/v1/computers")).status).toBe(404);
    expect((await call(owner, "PATCH", `/executor/v1/computers/${mine.computerId}`, { name: "x1" })).status).toBe(404);
    expect((await call(owner, "GET", path)).body).not.toHaveProperty("computerTask");
    expect(await counts()).toEqual(at);
    const plain = await call(owner, "POST", path + "/run", { input: { note: "a" } });
    expect(plain.status).toBe(201);
    expect(plain.body).not.toHaveProperty("targetComputerId");
    expect((await counts()).sessions).toBe(at.sessions);
    expect(await db.run.findUniqueOrThrow({ where: { id: plain.body.id } })).toMatchObject({ targetComputerId: null, input: { note: "a" } });
  });
});
