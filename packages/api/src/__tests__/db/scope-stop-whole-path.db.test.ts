/**
 * ONY-05, the whole path with GOVERNANCE_SCOPE_STOP ON: the real stop, release, run and rerun routes over HTTP, the real
 * queue and worker (processRun), executor, agent loop, provider client and tool executor on a real Postgres. Stand-ins:
 * the socket to the provider, one harmless tool and the push. Runs as the schema owner and as aicos_app.
 *
 *   S1  stop → a run started afterwards is refused by processRun before a model is asked; release → the next run completes
 *   S2  stop while the model answers → the run is cancelled, the tool it asked for never runs, no second model call
 *   S3  the same when the fan-out misses the run: it ends FAILED with the stop as its reason, pushed once
 *   S4  stop while a step rerun works: its run is over, so only the check inside the loop can end it
 *   S5  many refusals of one run at the same instant: every one is recorded, one is pushed
 *   S6  the same as S3 while the run waits for the approval of another step: no further model call, the wait stays
 *   S7  a run ended by a hard stop whose step still works: the Stop ends that step too, the run keeps its own reason
 *   S8  a Stop pressed several times pushes once
 *   S9  a Stop between the two models of a cascade: no second call, the first answer is kept with the step; also when the second fails
 *   H   the hard stop of one run, with the switch OFF: no further turn, its own end stays, its approvals end with it
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Prisma, type PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const TOOL = "ony05_note";
/** The provider: its first answer asks for the tool, every later one ends the step. `during` runs while an answer is on its way.
 * With `answer`, every answer is that text and asks for nothing. */
const wire = vi.hoisted(() => ({ calls: 0, sent: "", answer: "", during: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ role: string }> };
    wire.calls += 1;
    wire.sent = JSON.stringify(body.messages);
    await wire.during?.();
    const asks = !wire.answer && !body.messages.some(m => m.role === "tool");
    const message = wire.answer ? { content: wire.answer } : asks
      ? { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: TOOL, arguments: "{}" } }] }
      : { content: "done" };
    return new Response(JSON.stringify({ model: body.model, choices: [{ message, finish_reason: asks ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
const push = vi.hoisted(() => vi.fn(async (_tenantId: string, _kind: string, _message: { data?: { id?: string } }) => undefined));
vi.mock("../../services/push", () => ({ notifyTenantUsers: push }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const LONG = 120_000;
type Answer = { status: number; body: Record<string, any> };

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("ONY-05 the whole path of a stop, switch on", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  let agentId: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  let ran = 0;

  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const answer = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: answer.status, body: await answer.json() as Record<string, any> };
  };
  const scope = () => ({ scope: "company", id: seed.companyId });
  const engage = () => call("POST", "/governance/scope-stop", { ...scope(), reason: "drill" });
  const release = () => call("POST", "/governance/scope-stop/release", scope());
  /** Engaged, but the fan-out never reached any run: only the latch row exists. */
  const latchOnly = () => db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "governance.global_stop", resource: "company", resourceId: seed.companyId, details: {} } });
  const startRun = async () => {
    const r = await call("POST", `/pipelines/${seed.pipelineId}/run`, {});
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return r.body.id as string;
  };
  const until = async <T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> => {
    for (const end = Date.now() + ms; ;) {
      const v = await read();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
      await new Promise(r => setTimeout(r, 50));
    }
  };
  const run = (id: string) => db.run.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { createdAt: "asc" } } } });
  const ended = (id: string) => until(async () => {
    const r = await run(id);
    return ["FAILED", "COMPLETED", "CANCELLED"].includes(r.status) && r.steps.every(s => s.status !== "RUNNING" && (s.status !== "PENDING" || r.status !== "CANCELLED")) && r;
  }, "the end of the run");
  const refusals = (runId: string) => db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: "governance.scope_stop" } });
  const pushes = (runId: string) => push.mock.calls.filter(([, kind, message]) => kind === "risk" && message.data?.id === runId).length;

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true");
    db = makeClient();
    seed = await seedTenant(db, "ony05w");
    const { tenantId, companyId, pipelineId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, name: "Test Admin", role: "ADMIN", email: `${userId}@example.invalid` } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: TOOL, description: "Take a note (test)", inputSchema: { type: "object", properties: {} },
      handler: async () => { ran += 1; return { ok: true }; }, meta: { requiresApproval: false } });
    ({ id: agentId } = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "t", tools: [TOOL], autonomy: "AUTONOMOUS" } }));
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "write", agentRole: "writer", order: 0 }] } });
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });

    const { governanceRouter } = await import("../../modules/governance/router");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { runRouter } = await import("../../modules/run/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/governance", governanceRouter);
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use("/approvals", approvalRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, LONG);
  beforeEach(async () => {
    wire.during = undefined;
    await release();
    wire.calls = 0;
    ran = 0;
    push.mockClear();
  });
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllEnvs();
  }, LONG);

  it("S1 a run started under the stop is refused by processRun; the list names who stopped what; after the release the next run completes", async () => {
    const stop = await engage();
    expect(stop).toMatchObject({ status: 200, body: { success: true, scope: "company", stopped: [] } });
    expect((await call("GET", "/governance/scope-stop")).body.latches).toEqual([{
      id: stop.body.latchId, scope: "company", targetId: seed.companyId, targetName: expect.any(String), reason: "drill",
      engagedBy: userId, engagedByName: "Test Admin", engagedAt: expect.any(String),
    }]);

    const refused = await ended(await startRun());
    expect(refused).toMatchObject({ status: "FAILED", error: "Global stop is engaged (company)", steps: [] });
    expect(wire.calls).toBe(0);
    expect(await refusals(refused.id)).toHaveLength(1);
    await until(async () => pushes(refused.id) === 1, "the push");

    expect((await release()).body.released).toEqual([stop.body.latchId]);
    expect((await call("GET", "/governance/scope-stop")).body.latches).toEqual([]);
    const free = await ended(await startRun());
    expect(free).toMatchObject({ status: "COMPLETED", steps: [expect.objectContaining({ status: "COMPLETED" })] });
    expect({ calls: wire.calls, ran }).toEqual({ calls: 2, ran: 1 });
  }, LONG);

  it("S2 stop while the model answers: the run is cancelled and the tool the answer asks for never runs", async () => {
    let stop: Answer | undefined;
    wire.during = async () => { stop ??= await engage(); };
    const over = await ended(await startRun());
    expect(stop!.body.stopped).toEqual([over.id]);
    expect(over.status).toBe("CANCELLED");
    // The answer was already on its way: paid and recorded. Nothing after it.
    expect({ calls: wire.calls, ran }).toEqual({ calls: 1, ran: 0 });
    expect(over.steps).toEqual([expect.objectContaining({ status: "FAILED", error: "The run was cancelled." })]);
    expect(await refusals(over.id)).toEqual([]);
    expect(pushes(over.id)).toBe(0);
  }, LONG);

  it("S3 a run the fan-out missed ends at the same place, FAILED with the stop as its reason and one push", async () => {
    let done = false;
    wire.during = async () => { if (!done) await latchOnly(); done = true; };
    const over = await ended(await startRun());
    expect(over.status).toBe("FAILED");
    expect(over.error).toContain("Global stop is engaged (company)");
    expect({ calls: wire.calls, ran }).toEqual({ calls: 1, ran: 0 });
    expect((await refusals(over.id)).map(r => r.details)).toEqual([expect.objectContaining({ stepId: over.steps[0].id })]);
    await until(async () => pushes(over.id) === 1, "the push");
  }, LONG);

  it("S4 a stop reaches a step rerun at work, although its run is over; before it starts it is a 409", async () => {
    const runId = await seedRun(db, seed, "FAILED", "FAILED");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId } });
    const old = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, reasoning: "", name: "write", status: "FAILED", error: "old error", startedAt: new Date(), completedAt: new Date() } });
    let stop: Answer | undefined;
    wire.during = async () => { stop ??= await engage(); };
    const answer = await call("POST", `/runs/steps/${old.id}/rerun`, {});
    expect(answer).toMatchObject({ status: 200, body: { status: "FAILED", reasoning: expect.stringContaining("Global stop is engaged (company)") } });
    expect(stop!.body.stopped).toEqual([]);
    expect({ calls: wire.calls, ran }).toEqual({ calls: 1, ran: 0 });
    const [first, attempt] = (await run(runId)).steps;
    expect(first).toEqual(old);
    expect(attempt).toMatchObject({ status: "FAILED" });
    expect(attempt.completedAt).not.toBeNull();
    expect((await refusals(runId)).map(r => r.details)).toEqual([expect.objectContaining({ source: "step_rerun", stepId: old.id, attemptId: attempt.id, pushed: false })]);

    const again = await call("POST", `/runs/steps/${old.id}/rerun`, {});
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain("scope_stop_engaged");
    expect(wire.calls).toBe(1);
    expect(pushes(runId)).toBe(0);

    await release();
    wire.during = undefined;
    expect(await call("POST", `/runs/steps/${old.id}/rerun`, {})).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
    expect(ran).toBe(1);
  }, LONG);

  it("S5 twelve refusals of one run at the same instant: twelve records, one push; the next latch pushes again", async () => {
    const { runGovernanceChecks } = await import("../../modules/governance/engine");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const runId = await seedRun(db, seed, "RUNNING");
    const atOnce = () => Promise.all(Array.from({ length: 12 }, () => runWithTenant(seed.tenantId, () => runGovernanceChecks(runId, seed.tenantId, 0))));
    await latchOnly();
    expect((await atOnce()).every(r => !r.allowed)).toBe(true);
    const rows = await refusals(runId);
    expect(rows).toHaveLength(12);
    expect(rows.filter(r => (r.details as { pushed?: boolean }).pushed !== false)).toHaveLength(1);
    expect(pushes(runId)).toBe(1);

    await release();
    await latchOnly();
    await atOnce();
    expect(pushes(runId)).toBe(2);
  }, LONG);

  it("S6 a step at work in a run that waits for somebody else's approval takes no further turn; after release and approval it goes on where it was", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    let id = "";
    wire.during = async () => {
      if (wire.calls > 1) return;
      await db.run.update({ where: { id }, data: { status: "WAITING_APPROVAL" } });
      await latchOnly();
    };
    const gate = Promise.withResolvers<void>();
    const inner = wire.during;
    wire.during = async () => { await gate.promise; await inner(); };
    id = await startRun();
    gate.resolve();
    const over = await until(async () => { const r = await run(id); return r.status === "WAITING_APPROVAL" && r.steps[0]?.status === "PENDING" && r; }, "the parked step");
    expect(over.error).toBeNull();
    expect({ calls: wire.calls, ran }).toEqual({ calls: 1, ran: 1 });
    expect(await refusals(id)).toEqual([]);
    expect(over.steps[0].reasoning).toContain("global Stop");

    await release();
    await db.run.update({ where: { id }, data: { status: "RUNNING" } }); // what a decision does
    const { enqueueRun } = await import("../../modules/pipeline/runner");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await runWithTenant(seed.tenantId, () => enqueueRun(id));
    const done = await ended(id);
    expect(done).toMatchObject({ status: "COMPLETED", steps: [{ id: over.steps[0].id, status: "COMPLETED" }] });
    expect({ calls: wire.calls, ran }).toEqual({ calls: 2, ran: 1 }); // the tool is not run again
    expect(wire.sent).toContain("interrupted between two turns");
    expect(wire.sent).not.toContain("paused for human approval");
    expect(Number(done.steps[0].costUsd)).toBeGreaterThan(Number(over.steps[0].costUsd));
    vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
  }, LONG);

  it.each(["false", "true"])("S7 a step still at work in a run that a hard stop already ended obeys the global Stop (JOB_STATE_DUAL_WRITE=%s)", async (dual) => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    let id = "";
    let stop: Answer | undefined;
    const gate = Promise.withResolvers<void>();
    wire.during = async () => {
      await gate.promise;
      if (stop) return;
      expect((await call("POST", `/governance/hard-stop/${id}`, { reason: "enough" })).status).toBe(200);
      stop = await engage();
    };
    id = await startRun();
    gate.resolve();
    const over = await until(async () => { const r = await run(id); return r.steps[0]?.status === "FAILED" && r; }, "the end of the step");
    expect(stop!.body.stopped).not.toContain(id); // the fan-out has nothing to cancel here
    expect({ calls: wire.calls, ran }).toEqual({ calls: 1, ran: 0 });
    expect(over.steps[0].error).toBe("Global stop is engaged (company)");
    expect(await refusals(id)).toHaveLength(1);
    const { runQueue } = await import("../../lib/queue");
    await until(async () => (await runQueue.getActiveCount()) === 0, "the end of the job");
    expect(await run(id)).toMatchObject({ status: "FAILED", error: "Hard stop: enough" });
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
  }, LONG);

  it.each([["false", 1], ["true", 1], ["false", 2], ["true", 2]] as const)("S7 a step that ends by itself after the hard stop and the global Stop leaves the run its own end (JOB_STATE_DUAL_WRITE=%s, %i steps)", async (dual, steps) => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: ["write", "check"].slice(0, steps).map((name, order) => ({ name, agentRole: "writer", order })) } });
    let id = "";
    const gate = Promise.withResolvers<void>();
    wire.during = async () => {
      await gate.promise;
      if (wire.calls !== 2) return; // the last answer of the step: no tool call and no turn follows
      expect((await call("POST", `/governance/hard-stop/${id}`, { reason: "enough" })).status).toBe(200);
      expect((await engage()).status).toBe(200);
    };
    try {
      id = await startRun();
      gate.resolve();
      await until(async () => (await run(id)).steps[0]?.status === "COMPLETED", "the end of the step");
      const { runQueue } = await import("../../lib/queue");
      await until(async () => (await runQueue.getActiveCount()) === 0, "the end of the job");
      expect(wire.calls).toBe(2);
      expect(await run(id)).toMatchObject({ status: "FAILED", error: "Hard stop: enough", steps: [{ status: "COMPLETED" }] });
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: id, action: { in: ["run.completed", "run.governance_stop"] } } })).toBe(0);
    } finally {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "write", agentRole: "writer", order: 0 }] } });
    }
  }, LONG);

  describe("H a hard stop with the global Stop switched off", () => {
    const steps = (n: number) => db.pipeline.update({ where: { id: seed.pipelineId },
      data: { steps: ["write", "check"].slice(0, n).map((name, order) => ({ name, agentRole: "writer", order })) } });
    /** Starts a run and stops it hard while the model gives its answer number `at`; returns it when its job is over. */
    const stoppedDuring = async (at: number) => {
      let id = "";
      const gate = Promise.withResolvers<void>();
      wire.during = async () => {
        await gate.promise;
        if (wire.calls === at) expect((await call("POST", `/governance/hard-stop/${id}`, { reason: "enough" })).status).toBe(200);
      };
      id = await startRun();
      gate.resolve();
      await until(async () => { const r = await run(id); return r.steps.length > 0 && r.steps.every(x => x.status !== "RUNNING"); }, "the end of the step");
      const { runQueue } = await import("../../lib/queue");
      await until(async () => (await runQueue.getActiveCount()) === 0, "the end of the job");
      return run(id);
    };
    const closing = (id: string) => db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: id, action: { in: ["run.completed", "run.failed", "run.governance_stop"] } } });
    beforeEach(() => { vi.stubEnv("GOVERNANCE_SCOPE_STOP", "false"); });
    afterEach(async () => {
      wire.during = undefined;
      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true");
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
      await steps(1);
    });

    it.each(["false", "true"])("H1 a step at work takes no further turn (JOB_STATE_DUAL_WRITE=%s)", async (dual) => {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
      const over = await stoppedDuring(1);
      expect(wire.calls).toBe(1);
      expect(over).toMatchObject({ status: "FAILED", error: "Hard stop: enough", steps: [{ status: "FAILED", error: "The run was stopped." }] });
      expect(await closing(over.id)).toBe(0);
    }, LONG);

    it.each([["false", 1], ["true", 1], ["false", 2], ["true", 2]] as const)("H2 a step that ends by itself leaves the run its own end (JOB_STATE_DUAL_WRITE=%s, %i steps)", async (dual, n) => {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
      await steps(n);
      const over = await stoppedDuring(2);
      expect(wire.calls).toBe(2);
      expect(over).toMatchObject({ status: "FAILED", error: "Hard stop: enough", steps: [{ status: "COMPLETED" }] });
      expect(await closing(over.id)).toBe(0);
    }, LONG);

    it.each(["false", "true"])("H3 the approvals of the run end with it, and a later yes starts nothing (JOB_STATE_DUAL_WRITE=%s)", async (dual) => {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
      const id = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      const other = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      const ask = (runId: string, type: "SPEND" | "INPUT") => db.approval.create({ data: { tenantId: seed.tenantId, runId, type, status: "PENDING", description: "d" } });
      const mine = [await ask(id, "SPEND"), await ask(id, "INPUT")];
      const foreign = await ask(other, "SPEND");
      expect((await call("POST", `/governance/hard-stop/${id}`, { reason: "enough" })).body).toEqual({ success: true, status: "FAILED", stopType: "hard_stop" });
      const jobs = await (await import("../../lib/queue")).runQueue.getJobCounts();
      for (const a of mine) {
        expect(await db.approval.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "REJECTED", decidedBy: null });
        expect((await call("POST", `/approvals/${a.id}/decide`, { decision: "APPROVED", note: "yes" })).status).toBe(409);
        expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: a.id, action: "approval.closed_by_stop" } })).toBe(1);
      }
      expect(await run(id)).toMatchObject({ status: "FAILED", error: "Hard stop: enough" });
      expect(await (await import("../../lib/queue")).runQueue.getJobCounts()).toEqual(jobs);
      expect((await db.approval.findUniqueOrThrow({ where: { id: foreign.id } })).status).toBe("PENDING");
      expect((await run(other)).status).toBe("WAITING_APPROVAL");
    }, LONG);

    it("H4 a person can still repeat a step of a run that was stopped hard", async () => {
      const over = await stoppedDuring(1);
      wire.during = undefined;
      expect(await call("POST", `/runs/steps/${over.steps[0].id}/rerun`, {})).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
      expect(wire.calls).toBe(3);
      expect(await run(over.id)).toMatchObject({ status: "FAILED", error: "Hard stop: enough" });
    }, LONG);

    it.each(["false", "true"])("H5 nothing starts the run again: not a card made after the stop, pause and resume, or retry (JOB_STATE_DUAL_WRITE=%s)", async (dual) => {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
      const id = await seedRun(db, seed, "RUNNING", "RUNNING");
      expect((await call("POST", `/governance/hard-stop/${id}`, { reason: "enough" })).status).toBe(200);
      const { runQueue } = await import("../../lib/queue");
      const jobs = await runQueue.getJobCounts();
      const late = await db.approval.create({ data: { tenantId: seed.tenantId, runId: id, type: "SPEND", status: "PENDING", description: "d" } });
      await call("POST", `/approvals/${late.id}/decide`, { decision: "APPROVED" });
      expect((await run(id)).status).toBe("FAILED");
      await db.approval.deleteMany({ where: { id: late.id } });
      expect((await call("POST", `/runs/${id}/retry`, {})).status).toBe(409);
      expect((await call("POST", `/runs/${id}/pause`, {})).status).toBe(409);
      expect((await call("POST", `/runs/${id}/resume`, {})).status).toBeGreaterThanOrEqual(400);
      expect(await run(id)).toMatchObject({ status: "FAILED", error: "Hard stop: enough" });
      expect(await runQueue.getJobCounts()).toEqual(jobs);
    }, LONG);

    it("H6 a run that failed in another way beside a step at work still gets its last write", async () => {
      let id = "";
      const gate = Promise.withResolvers<void>();
      wire.during = async () => {
        await gate.promise;
        if (wire.calls === 2) await db.run.update({ where: { id }, data: { status: "FAILED" } });
      };
      id = await startRun();
      gate.resolve();
      expect(await until(async () => { const r = await run(id); return r.status === "COMPLETED" && r; }, "the last write")).toMatchObject({ error: null });
    }, LONG);

    it("H7 a run stopped during the last answer stays CANCELLED", async () => {
      let id = "";
      const gate = Promise.withResolvers<void>();
      wire.during = async () => {
        await gate.promise;
        if (wire.calls === 2) expect((await call("POST", `/runs/${id}/stop`, {})).status).toBe(200);
      };
      id = await startRun();
      gate.resolve();
      await until(async () => (await run(id)).steps[0]?.status === "COMPLETED", "the end of the step");
      const { runQueue } = await import("../../lib/queue");
      await until(async () => (await runQueue.getActiveCount()) === 0, "the end of the job");
      expect((await run(id)).status).toBe("CANCELLED");
      expect(await closing(id)).toBe(0);
    }, LONG);
  });

  it("S8 a Stop pressed several times is one push for a run that meets all of them", async () => {
    const { runGovernanceChecks } = await import("../../modules/governance/engine");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const runId = await seedRun(db, seed, "RUNNING");
    for (let i = 0; i < 6; i++) {
      await latchOnly();
      expect((await runWithTenant(seed.tenantId, () => runGovernanceChecks(runId, seed.tenantId, 0))).allowed).toBe(false);
    }
    expect(await refusals(runId)).toHaveLength(6);
    expect(pushes(runId)).toBe(1);
  }, LONG);

  describe("S9 the step asks a cheap model first and would ask a second one", () => {
    const FIRST = "I cannot answer that, insufficient information.";
    let before: string;
    beforeEach(async () => {
      wire.answer = FIRST;
      before = (await db.agent.findUniqueOrThrow({ where: { id: agentId } })).model;
      await db.agent.update({ where: { id: agentId }, data: { tools: [], model: "zai-glm-4.7", modelMode: "CASCADE", modelModeConfig: { cheapModel: "gpt-oss-120b" } } });
    });
    afterEach(async () => {
      wire.answer = "";
      wire.during = undefined;
      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true");
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      await db.agent.update({ where: { id: agentId }, data: { tools: [TOOL], model: before, modelMode: null, modelModeConfig: Prisma.DbNull } });
    });
    const kept = { stoppedAnswer: { text: FIRST, provider: "CEREBRAS", model: "gpt-oss-120b" } };

    it("without a Stop both models are asked and no answer is kept apart", async () => {
      const over = await ended(await startRun());
      expect(over.status).toBe("COMPLETED");
      expect(wire.calls).toBe(2);
      expect(over.steps[0].output).not.toHaveProperty("stoppedAnswer");
    }, LONG);

    it.each([
      ["the run is cancelled by the Stop", () => engage(), "CANCELLED", "FAILED"],
      ["the fan-out missed the run", () => latchOnly(), "FAILED", "FAILED"],
    ] as const)("%s: no second call, the first answer is handed over with the run", async (_name, stop, runStatus, stepStatus) => {
      let pressed = false;
      wire.during = async () => { if (!pressed) { pressed = true; await stop(); } };
      const over = await ended(await startRun());
      expect(wire.calls).toBe(1);
      expect(over).toMatchObject({ status: runStatus, steps: [{ status: stepStatus, output: kept }] });
      const read = await call("GET", `/runs/${over.id}`);
      expect(read.body.steps[0].output).toEqual(kept);
      expect(Number(over.steps[0].costUsd)).toBeGreaterThan(0); // what the first answer cost stays counted
    }, LONG);

    it.each([
      ["the spend limits off", "false", "gpt-oss-120b", "zai-glm-4.7", []],
      // Only a model with a list price is held: an answered call is settled, a failed one stays held at its maximum.
      ["the spend limits on, a list price for the first", "true", "gpt-oss-120b", "zai-glm-4.7", [{ model: "gpt-oss-120b", state: "settled" }]],
      ["the spend limits on, a list price for the second", "true", "zai-glm-4.7", "gpt-oss-120b", [{ model: "gpt-oss-120b", state: "open" }]],
    ] as const)("the second model fails, %s: the step fails as before, and the first answer is handed over marked as that", async (_name, cap, first, second, held) => {
      vi.stubEnv("PROVIDER_SPEND_CAP", cap);
      await db.agent.update({ where: { id: agentId }, data: { model: second, modelModeConfig: { cheapModel: first } } });
      wire.during = async () => { if (wire.calls > 1) throw new Error("socket hang up"); };
      const over = await ended(await startRun());
      const failed = { stoppedAnswer: { text: FIRST, provider: "CEREBRAS", model: first, failed: true } };
      expect(over).toMatchObject({ status: "FAILED", steps: [{ status: "FAILED", output: failed }] });
      expect(over.steps).toHaveLength(1);
      expect(wire.calls).toBe(2);
      const holds = await db.spendHold.findMany({ where: { tenantId: seed.tenantId, runId: over.id }, select: { model: true, state: true }, orderBy: { model: "asc" } });
      expect(holds).toEqual(held);
      expect((await call("GET", `/runs/${over.id}`)).body.steps[0].output).toEqual(failed);
      expect(Number(over.steps[0].costUsd)).toBeGreaterThan(0);
      expect(JSON.stringify(over.output)).not.toContain(FIRST); // never the result of the run
    }, LONG);

    it("a hard stop of the run does the same", async () => {
      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "false");
      let id = "";
      const gate = Promise.withResolvers<void>();
      wire.during = async () => { await gate.promise; expect((await call("POST", `/governance/hard-stop/${id}`, { reason: "enough" })).status).toBe(200); };
      id = await startRun();
      gate.resolve();
      const over = await ended(id);
      expect(wire.calls).toBe(1);
      expect(over).toMatchObject({ status: "FAILED", error: "Hard stop: enough", steps: [{ output: kept }] });
    }, LONG);
  });
});
