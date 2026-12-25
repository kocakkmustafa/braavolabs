/**
 * What happens to the open approvals of a run that ends by itself, on the real path: the run and decide routes over HTTP, the
 * real queue and worker, executor, agent loop and tool gate on a real Postgres. Stand-ins: the socket to the provider and one
 * harmless tool that asks before it runs. Runs as the schema owner and as aicos_app, with JOB_STATE_DUAL_WRITE off and on.
 *
 *   C1  a run that waits for a person does not run into the time limit, and the yes lets it go on
 *   C2  the last step asked: the run waits for the answer instead of ending over it
 *   C3  a run that fails, by a step, the time limit or its budget, takes its open approvals with it; a later yes starts nothing
 *   C4  what is not about the run's own work stays open: the offer to go on elsewhere, a site question, another run's approval
 *   C5  a yes on a run that already ended is kept and starts nothing
 *   C6  the end and a yes at the same instant: no deadlock, and nothing is left open
 *   C7  the ends outside the step loop: a manager's run, a refused start, a crash with no retry left, a run nobody owns
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const TOOL = "ended_cards_send";
/** The provider: a conversation without a tool result asks for the tool, any other one ends the step. */
const wire = vi.hoisted(() => ({ calls: 0, asks: true, during: undefined as undefined | ((call: number) => Promise<unknown>) }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ role: string }> };
    wire.calls += 1;
    await wire.during?.(wire.calls);
    const asks = wire.asks && !body.messages.some(m => m.role === "tool");
    const message = asks
      ? { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: TOOL, arguments: "{}" } }] }
      : { content: "done" };
    return new Response(JSON.stringify({ model: body.model, choices: [{ message, finish_reason: asks ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: async () => undefined }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const LONG = 120_000;
type Answer = { status: number; body: Record<string, any> };
const BOTH = ["false", "true"] as const;

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("the open approvals of a run that ends by itself", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  let agentId: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;

  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const answer = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: answer.status, body: await answer.json() as Record<string, any> };
  };
  const steps = (...defs: Array<Record<string, unknown>>) =>
    db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: defs.map((d, order) => ({ name: `s${order}`, agentRole: "writer", order, ...d })) as never } });
  const until = async <T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> => {
    for (const end = performance.now() + ms; ;) {
      const v = await read();
      if (v) return v;
      if (performance.now() > end) throw new Error(`timeout waiting for ${what}`);
      await new Promise(r => setTimeout(r, 50));
    }
  };
  const run = (id: string) => db.run.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { createdAt: "asc" } } } });
  const cards = (runId: string) => db.approval.findMany({ where: { runId }, orderBy: { createdAt: "asc" } });
  const queue = async () => (await import("../../lib/queue")).runQueue;
  const jobs = async () => { const c = await (await queue()).getJobCounts("active", "waiting", "delayed"); return c.active + c.waiting + c.delayed; };
  const idle = () => until(async () => await jobs() === 0, "the end of the job");
  /** Starts a run and returns it when its job is over. `during` sees the run's id before the first answer. */
  const started = async (during?: (id: string, call: number) => Promise<unknown>) => {
    let id = "";
    const gate = Promise.withResolvers<void>();
    wire.during = async n => { await gate.promise; await during?.(id, n); };
    const r = await call("POST", `/pipelines/${seed.pipelineId}/run`, {});
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    id = r.body.id;
    gate.resolve();
    await until(async () => (await run(id)).status !== "PENDING", "the start");
    await idle();
    return run(id);
  };
  const card = (runId: string, data: Record<string, unknown> = {}) =>
    db.approval.create({ data: { tenantId: seed.tenantId, runId, type: "SPEND", status: "PENDING", description: "d", ...data } as never });
  const yes = (id: string) => call("POST", `/approvals/${id}/decide`, { decision: "APPROVED", note: "yes" });
  const real = Date.now.bind(Date);
  /** The clock of this process goes ahead; the database keeps its own. */
  const later = (minutes: number) => { vi.spyOn(Date, "now").mockImplementation(() => real() + minutes * 60_000); };
  const inTenant = async <T>(fn: () => Promise<T>) => (await import("../../lib/tenant-context")).runWithTenant(seed.tenantId, fn);
  const statusOf = async (id: string) => (await db.approval.findUniqueOrThrow({ where: { id } })).status;
  const closed = async (id: string) => {
    expect(await db.approval.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "REJECTED", decidedBy: null });
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: id, action: "approval.closed_by_end" } })).toBe(1);
  };
  const handoff = async (runId: string) => {
    const ledger = await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC", fromModel: "test-model",
      reason: "MANUAL", status: "OPEN", checkpoint: { messages: [], turn: 0, costSoFarUsd: 0 } } });
    return { ledger, offer: await card(runId, { type: "HANDOFF", metadata: { handoffId: ledger.id } }) };
  };
  const siteQuestion = (runId: string) => card(runId, { type: "INPUT", metadata: { scopedPermissionQuestion: {} } });

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    db = makeClient();
    seed = await seedTenant(db, "endcards");
    const { tenantId, companyId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, name: "Test Admin", role: "ADMIN", email: `${userId}@example.invalid` } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: TOOL, description: "Send a note (test)", inputSchema: { type: "object", properties: {} },
      handler: async () => ({ ok: true }), meta: { requiresApproval: true } });
    ({ id: agentId } = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "t", tools: [TOOL], autonomy: "BALANCED" } }));
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });

    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/approvals", approvalRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, LONG);
  beforeEach(() => { wire.calls = 0; wire.asks = true; wire.during = undefined; });
  afterEach(async () => {
    await idle();
    wire.during = undefined;
    vi.restoreAllMocks();
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { pipelineType: "SEQUENTIAL" } });
  });
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllEnvs();
  }, LONG);

  it.each(BOTH)("C1 a waiting run does not run into the time limit; the yes lets it go on (JOB_STATE_DUAL_WRITE=%s)", async dual => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    await steps({}, {});
    const waiting = await started(async (_id, n) => { if (n === 2) later(16); });
    vi.restoreAllMocks();
    expect(waiting).toMatchObject({ status: "WAITING_APPROVAL", error: null });
    const [asked] = await cards(waiting.id);
    expect(asked.status).toBe("PENDING");
    wire.asks = false;
    expect((await yes(asked.id)).status).toBe(200);
    expect(await until(async () => { const r = await run(waiting.id); return r.status === "COMPLETED" && r; }, "the end")).toMatchObject({ error: null });
    await idle();
  }, LONG);

  it.each(BOTH)("C2 the last step asked: the run waits for the answer, then ends (JOB_STATE_DUAL_WRITE=%s)", async dual => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    await steps({});
    const waiting = await started();
    expect(waiting).toMatchObject({ status: "WAITING_APPROVAL", completedAt: null });
    const [asked] = await cards(waiting.id);
    const spent = wire.calls;
    expect((await yes(asked.id)).status).toBe(200);
    const over = await until(async () => { const r = await run(waiting.id); return r.status === "COMPLETED" && r; }, "the end");
    expect(over.output).toMatchObject({ lastStepOutput: expect.anything() });
    expect(over.steps).toHaveLength(1);
    expect(wire.calls).toBe(spent);
    await idle();
  }, LONG);

  it("C2 b of two approvals one was given and the run went on: its end waits for the other", async () => {
    await steps({});
    wire.asks = false;
    let second = "";
    const parked = await started(async id => { second = (await card(id)).id; });
    expect(parked.status).toBe("WAITING_APPROVAL");
    expect((await yes(second)).status).toBe(200);
    await until(async () => (await run(parked.id)).status === "COMPLETED", "the end");
    await idle();
  }, LONG);

  describe.each(BOTH)("C3 a run that fails takes its open approvals with it (JOB_STATE_DUAL_WRITE=%s)", dual => {
    beforeEach(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", dual); });
    const nothingStarts = async (runId: string, id: string) => {
      const before = await run(runId);
      expect((await yes(id)).status).toBe(409);
      expect(await jobs()).toBe(0);
      expect(await run(runId)).toEqual(before);
    };

    it("a step beside the one that asked fails", async () => {
      await steps({}, { order: 0, agentRole: "nobody" });
      const over = await started();
      expect(over.status).toBe("FAILED");
      const [asked, ...rest] = await cards(over.id);
      expect(rest).toHaveLength(0);
      await closed(asked.id);
      await nothingStarts(over.id, asked.id);
    }, LONG);

    it("the time limit", async () => {
      await steps({}, {});
      wire.asks = false;
      let open = "";
      const over = await started(async (id, n) => { if (n === 1) { open = (await card(id)).id; later(16); } });
      vi.restoreAllMocks();
      expect(over).toMatchObject({ status: "FAILED", error: expect.stringContaining("timed out") });
      await closed(open);
      await nothingStarts(over.id, open);
    }, LONG);

    it("the budget of the run", async () => {
      await steps({}, {});
      wire.asks = false;
      let open = "";
      const over = await started(async (id, n) => {
        if (n !== 1) return;
        open = (await card(id)).id;
        await db.run.update({ where: { id }, data: { jobBudget: { maxSteps: 1 } } });
      });
      expect(over).toMatchObject({ status: "FAILED", error: expect.stringMatching(/budget/i) });
      await closed(open);
      await nothingStarts(over.id, open);
    }, LONG);
  });

  it("C4 the offer to go on elsewhere, a site question and another run's approval stay open when a run fails", async () => {
    const id = await seedRun(db, seed, "RUNNING");
    const { ledger, offer } = await handoff(id);
    const kept = [offer.id, (await siteQuestion(id)).id, (await card(await seedRun(db, seed, "WAITING_APPROVAL"))).id];
    const own = await card(id);
    const { writeLifecycle } = await import("../../modules/run/write-lifecycle");
    expect(await inTenant(() => writeLifecycle(id, seed.tenantId, "FAILED", { completedAt: new Date() }))).toBe(true);
    await closed(own.id);
    expect(await Promise.all(kept.map(statusOf))).toEqual(["PENDING", "PENDING", "PENDING"]);
    expect((await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } })).status).toBe("OPEN");
  }, LONG);

  it.each(BOTH)("C4 c an old offer does not end a run that went on; its own approval still counts (JOB_STATE_DUAL_WRITE=%s)", async dual => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    const id = await seedRun(db, seed, "WAITING_APPROVAL");
    const { offer } = await handoff(id);
    const own = await card(id);
    expect((await call("POST", `/approvals/${offer.id}/decide`, { decision: "REJECTED" })).status).toBe(200);
    expect((await run(id)).status).toBe("WAITING_APPROVAL");
    expect(await statusOf(own.id)).toBe("PENDING");
  }, LONG);

  it("C4 b a run that ends well has nothing left to go on with: the offer ends too, the site question stays and does not hold it", async () => {
    const id = await seedRun(db, seed, "RUNNING");
    const { ledger, offer } = await handoff(id);
    const question = await siteQuestion(id);
    const { writeLifecycle } = await import("../../modules/run/write-lifecycle");
    expect(await inTenant(() => writeLifecycle(id, seed.tenantId, "COMPLETED", { completedAt: new Date() }))).toBe(true);
    await closed(offer.id);
    expect((await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } })).status).toBe("CANCELLED");
    expect(await statusOf(question.id)).toBe("PENDING");
  }, LONG);

  it.each(BOTH.flatMap(d => (["FAILED", "COMPLETED"] as const).map(s => [d, s] as const)))(
    "C5 a yes on a run that already ended starts nothing (JOB_STATE_DUAL_WRITE=%s, %s)", async (dual, status) => {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
      const id = await seedRun(db, seed, status, status);
      const late = await card(id);
      expect((await yes(late.id)).status).toBe(200);
      expect(await jobs()).toBe(0);
      expect((await run(id)).status).toBe(status);
    }, LONG);

  it.each(BOTH)("C6 the end and a yes at the same instant: no deadlock, nothing left open (JOB_STATE_DUAL_WRITE=%s)", async dual => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    await steps({});
    wire.asks = false;
    const { writeLifecycle } = await import("../../modules/run/write-lifecycle");
    for (let i = 0; i < 20; i++) {
      const id = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      const a = await card(id);
      const [ended, answer] = await Promise.all([
        inTenant(() => writeLifecycle(id, seed.tenantId, "FAILED", { completedAt: new Date() }, { onlyIfStatus: ["RUNNING", "WAITING_APPROVAL"] })),
        yes(a.id),
      ]);
      expect([200, 409]).toContain(answer.status);
      expect(await statusOf(a.id)).toBe(answer.status === 200 ? "APPROVED" : "REJECTED");
      if (answer.status === 409) expect(ended).toBe(true);
    }
    await idle();
  }, LONG);

  describe("C7 the ends outside the step loop", () => {
    const managed = async (status: "RUNNING" | "PAUSED", outcome: { kind: "failure"; error: string } | { kind: "answer"; text: string }) => {
      const { closeManagerDispatch } = await import("../../modules/pipeline/manager-close");
      const id = await seedRun(db, seed, status);
      const startedAt = new Date();
      const row = await db.runStep.create({ data: { runId: id, agentId, stepIndex: 0, name: "manager:dispatch", status: "RUNNING", startedAt, reasoning: "r" } });
      const open = await card(id);
      const landed = await inTenant(() => closeManagerDispatch({ runId: id, tenantId: seed.tenantId, managerId: agentId, id: row.id, startedAt, costUsd: 0.5,
        promptTokens: 1, completionTokens: 1, outcome }));
      return { id, open: open.id, landed };
    };

    it("a manager's run that fails, and one that a person paused in the same moment", async () => {
      const failed = await managed("RUNNING", { kind: "failure", error: "no answer" });
      expect(failed.landed).toBe(true);
      await closed(failed.open);
      const paused = await managed("PAUSED", { kind: "failure", error: "no answer" });
      expect(paused.landed).toBe(false);
      expect(await statusOf(paused.open)).toBe("PENDING");
    }, LONG);

    it("a manager's answer waits while an approval is open", async () => {
      const held = await managed("RUNNING", { kind: "answer", text: "all done" });
      expect(held.landed).toBe(false);
      expect(await run(held.id)).toMatchObject({ status: "WAITING_APPROVAL",
        steps: [{ status: "PENDING", transcript: { managerResult: { kind: "answer", text: "all done" } } }] });
      expect(await statusOf(held.open)).toBe("PENDING");
      const { getBufferedRunEvents } = await import("../../lib/runEvents");
      expect((await getBufferedRunEvents(held.id)).at(-1)).toMatchObject({ type: "RUN_STATUS", status: "WAITING_APPROVAL" });
    }, LONG);

    it("a crash with no retry left", async () => {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
      const { recoverOrEnd } = await import("../../modules/run/ended-cards");
      const id = await seedRun(db, seed, "RUNNING", "RUNNING");
      const open = await card(id);
      expect(await inTenant(() => recoverOrEnd(id, { tenantId: seed.tenantId, maxRetries: 0 }))).toEqual({ action: "failed" });
      await closed(open.id);
    }, LONG);

    it("a run nobody owns", async () => {
      const { endOrphan } = await import("../../modules/run/run-owner");
      const id = await seedRun(db, seed, "RUNNING");
      const open = await card(id);
      expect(await endOrphan(seed.tenantId, id, 0, {}, "left alone")).not.toBeNull();
      await closed(open.id);
    }, LONG);

    it("a start that is refused", async () => {
      const id = await seedRun(db, seed, "RUNNING");
      const open = await card(id);
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { pipelineType: "HIERARCHICAL", managerAgentId: null } });
      const { enqueueRun } = await import("../../modules/pipeline/runner");
      await inTenant(() => enqueueRun(id));
      await until(async () => (await run(id)).status === "FAILED", "the refusal");
      await idle();
      await closed(open.id);
    }, LONG);
  });
});
