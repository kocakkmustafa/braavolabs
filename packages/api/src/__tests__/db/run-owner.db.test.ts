/**
 * GUV-03 (RUN_SINGLE_OWNER): one owner per run. Real PostgreSQL, real BullMQ queue and pipeline worker (concurrency 4, so two workers
 * are at one run at the same time), real executeTool; only the agent loop is scripted. A worker that died is a run whose owner time ran
 * out with its step still RUNNING; a worker that stands still is a loop that waits here while its owner time is ended in the database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../services/takeover-config", async (original) => ({
  ...(await original<typeof import("../../services/takeover-config")>()),
  resolveTakeoverConfig: async () => ({ provider: "DEEPSEEK", model: "m", apiKey: randomUUID() }),
}));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const dRedis = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;
const send = vi.fn();
const PROBE = "owner_send_probe";
const HOOK_MS = 120_000;

type Gov = { runId: string; runStepId: string; tenantId: string; companyId: string; assertResumeClaim?: () => Promise<void> };
type LoopArgs = { govContext: Gov; resumeMessages?: { role: string; content: string }[] };

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
function latch() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { open, opened };
}

dRedis("GUV-03: one owner per run (real PostgreSQL, two workers)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let agentId: string;
  let releaseQueueLock: () => Promise<void>;
  let owner: typeof import("../../modules/run/run-owner");
  let ctx: typeof import("../../modules/run/owner-context");
  let sweeper: typeof import("../../modules/run/owner-sweeper");
  let runner: typeof import("../../modules/pipeline/runner");
  let queue: typeof import("../../lib/queue");
  let tenant: typeof import("../../lib/tenant-context");
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;

  beforeAll(async () => { releaseQueueLock = await acquireRealQueueLock(TEST_REDIS_URL!); }, 300_000);
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "runowner");
    other = await seedTenant(db, "runowner2");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: PROBE, description: "probe tool (test)", inputSchema: { type: "object", properties: {} }, meta: { riskLevel: "low" },
      handler: (...a: unknown[]) => send(...a) } as never);
    owner = await import("../../modules/run/run-owner");
    ctx = await import("../../modules/run/owner-context");
    sweeper = await import("../../modules/run/owner-sweeper");
    runner = await import("../../modules/pipeline/runner");
    queue = await import("../../lib/queue");
    tenant = await import("../../lib/tenant-context");
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    Object.assign(runner.OWNER_WAIT, { minMs: 200, maxMs: 1_000 });
    process.env.RUN_WORKER_CONCURRENCY = "4";
    runner.initPipelineRunner();
  }, HOOK_MS);
  afterAll(async () => {
    await queue?.closeWorkers().catch(() => undefined);
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
    await releaseQueueLock?.();
  }, HOOK_MS);

  beforeEach(() => {
    vi.stubEnv("RUN_SINGLE_OWNER", "true");
    Object.assign(owner.OWNER_LEASE, { leaseMs: 90_000, renewMs: 20_000 });
    send.mockReset().mockResolvedValue({ ok: true });
    loopMock.mockReset().mockImplementation(async () => answer("done", 0.01));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const answer = (text: string, usd: number) => ({
    finalContent: text, turns: [{ content: text, inputTokens: 1, outputTokens: 1, costUsd: usd, stopReason: "end_turn", toolCalls: [] }],
    totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: usd, totalToolCalls: 0,
  });
  const inTenant = <T>(fn: () => Promise<T>) => tenant.runWithTenant(seed.tenantId, fn);
  const take = (runId: string) => owner.takeRun(seed.tenantId, runId);
  const enqueue = (runId: string) => inTenant(() => runner.enqueueRun(runId));
  const readRun = (runId: string) => db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } });
  const steps = (runId: string) => db.runStep.findMany({ where: { runId, run: { tenantId: seed.tenantId } }, orderBy: { createdAt: "asc" } });
  const patch = (runId: string, data: object) => db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data });
  const setSteps = (list: { name: string; order: number; config?: object }[]) => db.pipeline.update({
    where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: list.map((s) => ({ ...s, agentRole: "worker" })) as never } });
  const cutOff = (runId: string) => patch(runId, { ownerUntil: new Date(Date.now() - 1_000) });
  async function newRun(status: "PENDING" | "RUNNING" = "RUNNING") {
    await setSteps([{ name: "work", order: 0 }]);
    const runId = await seedRun(db, seed, status);
    await patch(runId, { budgetUsd: 5, input: { task: "do it" } });
    return runId;
  }
  /** What a worker leaves behind that took the run, opened a step and was then gone. */
  async function deadWorker(row: object = {}) {
    const runId = await newRun();
    expect((await take(runId)).kind).toBe("taken");
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "work", status: "RUNNING", reasoning: "", startedAt: new Date(), ...row } });
    await cutOff(runId);
    return { runId, stepId: step.id };
  }
  const saved = { messages: [{ role: "user", content: "do it" }, { role: "assistant", content: "first turn" }], turn: 1, toolUseMode: "native", costSoFarUsd: 0.02 };
  const callProbe = (gov: Gov) => executeTool(PROBE, { q: 1 }, gov as never);

  it("a dead worker's step goes on from its saved turns, on its own row, and keeps what it paid", async () => {
    const { runId, stepId } = await deadWorker({ transcript: saved, costUsd: 0.02 });
    await enqueue(runId);
    const run = await waitFor(async () => { const r = await readRun(runId); return r.status === "COMPLETED" && r.ownerUntil === null && r; }, "run COMPLETED");
    expect(loopMock).toHaveBeenCalledTimes(1);
    const { resumeMessages } = loopMock.mock.calls[0][0] as LoopArgs;
    expect(resumeMessages!.slice(0, 2)).toEqual(saved.messages);
    expect((await steps(runId)).map((s) => [s.id, s.status])).toEqual([[stepId, "COMPLETED"]]);
    expect(Number(run.costUsd)).toBeCloseTo(0.03, 6);
    expect(run.ownerFence).toBe(2);
  }, 60_000);

  it("a dead worker without a finished turn: the step starts again, once", async () => {
    const { runId, stepId } = await deadWorker();
    await enqueue(runId);
    await waitFor(async () => (await readRun(runId)).status === "COMPLETED", "run COMPLETED");
    expect(loopMock).toHaveBeenCalledTimes(1);
    expect((loopMock.mock.calls[0][0] as LoopArgs).resumeMessages).toBeUndefined();
    const rows = await steps(runId);
    expect(rows.filter((s) => s.status === "COMPLETED")).toHaveLength(1);
    expect(rows.find((s) => s.id === stepId)).toMatchObject({ status: "PENDING", startedAt: null });
  }, 60_000);

  it("a worker that died inside an outside action: the action is not repeated and the run says so", async () => {
    const { runId, stepId } = await deadWorker({ transcript: saved, outsideActionAt: new Date() });
    await enqueue(runId);
    const run = await waitFor(async () => { const r = await readRun(runId); return r.status === "FAILED" && r; }, "run FAILED");
    expect(run.error).toBe(owner.OUTSIDE_UNKNOWN);
    expect(run).toMatchObject({ ownerUntil: null, ownerFence: 2 });
    expect(await steps(runId)).toMatchObject([{ id: stepId, status: "FAILED", error: owner.OUTSIDE_UNKNOWN }]);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "run.failed" } })).toBe(1);
    await new Promise((r) => setTimeout(r, 500));
    expect(loopMock).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  it("a worker that stands still and comes back late: no model turn, no outside call, no write of it counts", async () => {
    Object.assign(owner.OWNER_LEASE, { renewMs: 3_600_000 }); // it stands still: nothing renews its time
    const runId = await newRun("PENDING");
    const [entered, back, left] = [latch(), latch(), latch()];
    const late: { guard?: unknown; tool?: unknown } = {};
    loopMock.mockImplementationOnce(async ({ govContext }: LoopArgs) => {
      entered.open();
      await back.opened;
      await govContext.assertResumeClaim!().catch((e) => { late.guard = e; });
      await callProbe(govContext).catch((e) => { late.tool = e; });
      setTimeout(left.open, 1_000);
      return answer("late", 7);
    }).mockImplementationOnce(async ({ govContext }: LoopArgs) => {
      const r = await callProbe(govContext);
      expect(r.status).toBe("COMPLETED");
      return answer("new owner", 0.01);
    });
    await enqueue(runId);
    await entered.opened;
    await cutOff(runId);
    await enqueue(runId);
    const done = await waitFor(async () => { const r = await readRun(runId); return r.status === "COMPLETED" && r; }, "run COMPLETED by the second worker");
    back.open();
    await left.opened;
    expect(late.guard).toMatchObject({ name: "Error", lost: true });
    expect(late.tool).toMatchObject({ lost: true });
    expect(send).toHaveBeenCalledTimes(1);
    const after = await readRun(runId);
    expect(after).toMatchObject({ status: "COMPLETED", output: done.output, ownerFence: 2, error: null });
    expect(Number(after.costUsd)).toBeCloseTo(0.01, 6);
    const rows = await steps(runId);
    const kept = rows.filter((s) => s.status === "COMPLETED");
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept[0].output)).toContain("new owner");
    expect(rows.filter((s) => s.status !== "COMPLETED").map((s) => s.status)).toEqual(["PENDING"]);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "run.completed" } })).toBe(1);
  }, 60_000);

  it("a late worker while the new owner is still at work: every kind of write is refused", async () => {
    const runId = await newRun();
    const first = await take(runId);
    if (first.kind !== "taken") throw new Error("not taken");
    await cutOff(runId);
    const second = await take(runId);
    expect(second).toMatchObject({ kind: "taken", owner: { fence: 2, takenOver: true } });
    const { transitionRun } = await import("../../modules/run/transition");
    const { writeLifecycle } = await import("../../modules/run/write-lifecycle");
    const { beatRun } = await import("../../modules/run/heartbeat");
    const { recoverCrashedRun } = await import("../../modules/run/crash-recovery");
    const { prisma } = await import("../../lib/db");
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "work", status: "RUNNING", reasoning: "", startedAt: new Date() } });
    const before = await readRun(runId);
    await inTenant(() => ctx.runAsOwner(first.owner, async () => {
      expect(await owner.stillOwnsRun(runId)).toBe(false);
      expect(await owner.saveRunCost(runId, 9)).toBe(false);
      for (const to of ["COMPLETED", "FAILED"] as const) expect(await writeLifecycle(runId, seed.tenantId, to, { costUsd: 9 })).toBe(false);
      expect(await transitionRun(prisma as never, runId, "NEEDS_APPROVAL", { tenantId: seed.tenantId, legacyUnchecked: true })).toMatchObject({ ok: false, reason: "lost_race" });
      expect(await beatRun(runId, seed.tenantId, { force: true, dualWrite: true })).toBe(false);
      expect(await recoverCrashedRun(prisma as never, runId, { tenantId: seed.tenantId, maxRetries: 3, dualWrite: true })).toEqual({ action: "lost" });
      await expect(owner.ownedWrite(runId, (tx) => tx.runStep.deleteMany({ where: { runId, run: { tenantId: seed.tenantId } } }))).rejects.toMatchObject({ lost: true });
      await expect(owner.noteOutsideAction(runId, step.id, PROBE)).rejects.toMatchObject({ lost: true });
    }));
    expect(await readRun(runId)).toEqual(before);
    expect(await steps(runId)).toMatchObject([{ id: step.id, status: "RUNNING", outsideActionAt: null }]);
    // Leaving does not free the run of the new owner either.
    await owner.workAsOwner(first.owner, async () => undefined);
    expect((await readRun(runId)).ownerUntil).toEqual(before.ownerUntil);
  }, 60_000);

  it("of several workers that take at once exactly one gets the run; another tenant gets nothing", async () => {
    const runId = await newRun();
    const got = await Promise.all(Array.from({ length: 8 }, () => take(runId)));
    expect(got.filter((g) => g.kind === "taken")).toHaveLength(1);
    expect(got.filter((g) => g.kind === "held")).toHaveLength(7);
    expect((await readRun(runId)).ownerFence).toBe(1);
    await cutOff(runId);
    expect(await owner.takeRun(other.tenantId, runId)).toEqual({ kind: "idle" });
    const again = await Promise.all(Array.from({ length: 8 }, () => take(runId)));
    expect(again.filter((g) => g.kind === "taken")).toHaveLength(1);
    expect((await readRun(runId)).ownerFence).toBe(2);
  }, 60_000);

  it("two jobs of one RUNNING run: the second waits without using an attempt and does no work", async () => {
    const runId = await newRun();
    loopMock.mockImplementation(async ({ govContext }: LoopArgs) => {
      await callProbe(govContext);
      await new Promise((r) => setTimeout(r, 1_500));
      return answer("done", 0.01);
    });
    const ids = await Promise.all([enqueue(runId), enqueue(runId)]);
    await waitFor(async () => (await readRun(runId)).status === "COMPLETED", "run COMPLETED");
    await waitFor(async () => (await Promise.all(ids.map((id) => queue.runQueue.getJobState(id)))).every((s) => s === "completed"), "both jobs completed");
    expect((await Promise.all(ids.map((id) => queue.runQueue.getJob(id)))).map((j) => j!.attemptsMade)).toEqual([1, 1]);
    expect(loopMock).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await steps(runId)).toHaveLength(1);
  }, 60_000);

  it("a waiting job is not taken for a crashed one: no retry is used up", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    await setSteps([{ name: "work", order: 0 }]);
    await patch(runId, { jobBudget: { maxRetries: 0 } });
    const holder = await take(runId);
    if (holder.kind !== "taken") throw new Error("not taken");
    const go = latch();
    const held = owner.workAsOwner(holder.owner, () => go.opened);
    const id = await enqueue(runId);
    await waitFor(async () => (await queue.runQueue.getJob(id))?.data?.ownerDelay, "the job waits for the owner");
    go.open();
    await held;
    const run = await waitFor(async () => { const r = await readRun(runId); return r.status !== "RUNNING" && r; }, "run over");
    expect(run).toMatchObject({ status: "COMPLETED", retryCount: 0 });
  }, 60_000);

  it("an owner at work keeps the run longer than its time, and gives it back at once", async () => {
    Object.assign(owner.OWNER_LEASE, { leaseMs: 1_500, renewMs: 300 });
    const runId = await newRun();
    const got = await take(runId);
    if (got.kind !== "taken") throw new Error("not taken");
    await owner.workAsOwner(got.owner, async () => {
      await new Promise((r) => setTimeout(r, 3_000));
      expect((await take(runId)).kind).toBe("held");
    });
    expect((await readRun(runId)).ownerUntil).toBeNull();
    // A check that arrives after that does not take it again.
    expect(await ctx.runAsOwner(got.owner, () => owner.stillOwnsRun(runId))).toBe(false);
    expect((await take(runId))).toMatchObject({ kind: "taken", owner: { takenOver: false } });
  }, 60_000);

  it("a manager run: delegations of a dead worker are parked, the manager's own row is left to its queue job", async () => {
    const pipeline = await db.pipeline.create({ data: { companyId: seed.companyId, name: "H", trigger: "MANUAL", steps: [], pipelineType: "HIERARCHICAL", managerAgentId: agentId } });
    const mk = async (mark: Date | null) => {
      const run = await db.run.create({ data: { pipelineId: pipeline.id, status: "RUNNING", tenantId: seed.tenantId, workspaceId: seed.companyId, ownerFence: 1, ownerUntil: new Date(Date.now() - 1_000) } });
      const row = (stepIndex: number, name: string, extra = {}) => db.runStep.create({ data: { runId: run.id, agentId, stepIndex, name, status: "RUNNING", reasoning: "", startedAt: new Date(), ...extra } });
      await row(0, "manager:dispatch");
      await row(1, "delegate:Worker", { transcript: saved, outsideActionAt: mark });
      return run.id;
    };
    const parked = await mk(null);
    expect((await take(parked)).kind).toBe("taken");
    expect((await steps(parked)).map((s) => [s.status, s.output])).toEqual([["RUNNING", null], ["PENDING", null]]);
    const unknown = await mk(new Date());
    expect(await take(unknown)).toMatchObject({ kind: "ended", error: owner.OUTSIDE_UNKNOWN });
    expect((await steps(unknown)).map((s) => s.status)).toEqual(["FAILED", "FAILED"]);
  }, 60_000);

  it("a delegate's outside action is noted on the manager as well, until the manager's own turn is saved", async () => {
    const runId = await newRun();
    const got = await take(runId);
    if (got.kind !== "taken") throw new Error("not taken");
    const row = (stepIndex: number, name: string) => db.runStep.create({ data: { runId, agentId, stepIndex, name, status: "RUNNING", reasoning: "", startedAt: new Date() } });
    const [manager, worker] = [await row(0, "manager:dispatch"), await row(1, "delegate:Worker")];
    await inTenant(() => ctx.runAsOwner(got.owner, () => owner.noteOutsideAction(runId, worker.id, PROBE, false, true)));
    expect((await steps(runId)).every((s) => s.outsideActionAt !== null)).toBe(true);
    // The delegate ended; the manager's turn with its answer was never saved.
    await db.runStep.update({ where: { id: worker.id, run: { tenantId: seed.tenantId } }, data: { status: "COMPLETED", outsideActionAt: null, costUsd: 0.5 } });
    await cutOff(runId);
    expect(await take(runId)).toMatchObject({ kind: "ended", costUsd: 0.5 });
    expect(Number((await readRun(runId)).costUsd)).toBe(0.5);
    expect((await steps(runId)).find((s) => s.id === manager.id)!.status).toBe("FAILED");
  }, 60_000);

  /** A manager run whose manager paid 0.5 and whose delegate paid 2 and then hangs; its worker is given up in the database. */
  async function managerCutOff(outside: boolean) {
    Object.assign(owner.OWNER_LEASE, { renewMs: 3_600_000 });
    const pipeline = await db.pipeline.create({ data: { companyId: seed.companyId, name: "H", trigger: "MANUAL", steps: [], pipelineType: "HIERARCHICAL", managerAgentId: agentId } });
    const worker = await db.agent.create({ data: { companyId: seed.companyId, name: "Hand", role: "hand", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    const run = await db.run.create({ data: { pipelineId: pipeline.id, status: "PENDING", tenantId: seed.tenantId, workspaceId: seed.companyId, budgetUsd: 50, input: { task: "do it" } } });
    const [hanging, back, left] = [latch(), latch(), latch()];
    type Paid = Gov & { onPaid: (usd: number, model: string) => void };
    loopMock.mockImplementationOnce(async ({ govContext }: { govContext: Paid }) => {
      govContext.onPaid(0.5, "m");
      await executeTool("delegate", { agentId: worker.id, task: "part" }, govContext as never).finally(left.open);
      return answer("late", 0.5);
    }).mockImplementationOnce(async ({ govContext }: { govContext: Paid }) => {
      govContext.onPaid(2, "m");
      if (outside) await callProbe(govContext);
      hanging.open();
      await back.opened;
      return answer("late", 2);
    });
    await enqueue(run.id);
    await hanging.opened;
    return { runId: run.id, workerId: worker.id, leave: async () => { back.open(); await left.opened; } };
  }

  it("a manager run that is cut off has cost what manager and delegate paid, for the run and for every limit that reads it", async () => {
    const { runId, workerId, leave } = await managerCutOff(true);
    // A limit sees the money while the run is at work, not only at its end.
    await waitFor(async () => Number((await readRun(runId)).costUsd) === 2.5, "the run's cost while it works");
    await waitFor(async () => (await steps(runId)).some((s) => s.agentId === workerId && Number(s.costUsd) === 2), "the delegate's own cost");
    await cutOff(runId);
    expect(await take(runId)).toMatchObject({ kind: "ended", costUsd: 2.5 });
    await leave();
    expect(Number((await readRun(runId)).costUsd)).toBe(2.5);
  }, 60_000);

  it("a manager run that another worker takes up starts from everything paid before, and counts nothing twice", async () => {
    const { runId, leave } = await managerCutOff(false);
    await waitFor(async () => Number((await readRun(runId)).costUsd) === 2.5, "the run's cost while it works");
    await cutOff(runId);
    loopMock.mockImplementationOnce(async ({ govContext }: { govContext: { onPaid: (usd: number, model: string) => void } }) => {
      govContext.onPaid(0.25, "m");
      return answer("done", 0.25);
    });
    await enqueue(runId);
    const run = await waitFor(async () => { const r = await readRun(runId); return r.status === "COMPLETED" && r; }, "run COMPLETED");
    await leave();
    expect(Number(run.costUsd)).toBe(2.75);
    expect(Number((await readRun(runId)).costUsd)).toBe(2.75);
  }, 60_000);

  it("with the switch off as well: a manager run shows its cost while it works, and ends with the same figure", async () => {
    vi.stubEnv("RUN_SINGLE_OWNER", "false");
    const { runId, workerId, leave } = await managerCutOff(false);
    await waitFor(async () => Number((await readRun(runId)).costUsd) === 2.5, "the run's cost while it works");
    await leave();
    const run = await waitFor(async () => { const r = await readRun(runId); return r.status === "COMPLETED" && r; }, "run COMPLETED");
    expect(Number(run.costUsd)).toBe(2.5);
    expect(Number((await steps(runId)).find((s) => s.agentId === workerId)!.costUsd)).toBe(2);
  }, 60_000);

  it("a worker that stopped between an approval request and the pause: the approval is kept with the step", async () => {
    const approvalId = randomUUID();
    const { approvalPauseText } = await import("../../modules/agent/approval-pause");
    const asked = { ...saved, messages: [saved.messages[0], { role: "assistant", content: "", toolCalls: [{ id: "c1", name: PROBE, input: {} }] },
      { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(approvalId) }) }] };
    const { runId } = await deadWorker({ transcript: asked });
    expect((await take(runId)).kind).toBe("taken");
    expect((await steps(runId))[0].output).toMatchObject({ approvalPause: { approvalIds: [approvalId] } });
  }, 60_000);

  const handoff = (runId: string, claimedAt: Date, runStepId?: string) => db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0, status: "CLAIMED",
    claimedAt, ...(runStepId ? { runStepId } : {}), reason: "MANUAL", fromProvider: "ANTHROPIC", fromModel: "m", toProvider: "DEEPSEEK",
    checkpoint: { messages: [saved.messages[0]], turn: 0 } } as never });

  it("a step cut off after a handoff goes on from its own turns", async () => {
    const { runId, stepId } = await deadWorker({ transcript: saved });
    await handoff(runId, new Date(Date.now() - 60_000));
    await enqueue(runId);
    await waitFor(async () => (await readRun(runId)).status === "COMPLETED", "run COMPLETED");
    expect(loopMock).toHaveBeenCalledTimes(1);
    expect(loopMock.mock.calls[0][0].resumeMessages.slice(0, saved.messages.length)).toEqual(saved.messages);
    expect((await steps(runId)).map((s) => [s.id, s.status])).toEqual([[stepId, "COMPLETED"]]);
  }, 60_000);

  it("the row a handoff left is no leg of it, however close the two clocks are", async () => {
    const { runId, stepId } = await deadWorker({ transcript: saved });
    await handoff(runId, new Date((await steps(runId))[0].createdAt.getTime() + 5_000), stepId);
    await enqueue(runId);
    await waitFor(async () => (await readRun(runId)).status === "COMPLETED", "run COMPLETED");
    expect(loopMock).toHaveBeenCalledTimes(1);
    expect((await steps(runId)).some((s) => s.id !== stepId && s.status === "COMPLETED")).toBe(true);
  }, 60_000);

  it("a worker that lost the run spends no approval", async () => {
    const runId = await newRun();
    const first = await take(runId);
    if (first.kind !== "taken") throw new Error("not taken");
    await cutOff(runId);
    expect((await take(runId)).kind).toBe("taken");
    const { prisma } = await import("../../lib/db");
    await inTenant(() => ctx.runAsOwner(first.owner, async () => {
      const spend = vi.fn();
      await expect(owner.ownedWrite(runId, spend)).rejects.toMatchObject({ lost: true });
      expect(spend).not.toHaveBeenCalled();
      expect(await owner.lostRunRefusal(prisma as never, runId)).toContain("another worker has the run");
    }));
  }, 60_000);

  it("a step on the owner's computer is asked again, never resumed as a conversation", async () => {
    const { runId, stepId } = await deadWorker({ transcript: saved });
    await setSteps([{ name: "work", order: 0, config: { executionHost: "computer" } }]);
    expect((await take(runId)).kind).toBe("taken");
    expect(await steps(runId)).toMatchObject([{ id: stepId, status: "PENDING", output: null }]);
  }, 60_000);

  describe("sweep", () => {
    const old = () => new Date(Date.now() - 10 * 60_000);
    const sweep = () => tenant.runWithoutTenant("test", () => sweeper.sweepAbandonedRuns({ tenantId: seed.tenantId }));
    const age = (runId: string) => db.$executeRaw`UPDATE runs SET updated_at = now() AT TIME ZONE 'UTC' - interval '10 minutes' WHERE id = ${runId} AND tenant_id = ${seed.tenantId}`;
    async function orphan(data: object = {}, id?: string) {
      const run = await db.run.create({ data: { ...(id ? { id } : {}), pipelineId: seed.pipelineId, status: "RUNNING", tenantId: seed.tenantId, workspaceId: seed.companyId,
        ownerFence: 1, ownerUntil: old(), ...data } });
      await age(run.id);
      return run.id;
    }
    beforeEach(async () => { await setSteps([{ name: "work", order: 0 }]); });

    it("leaves alone who waits for a person, for a computer, or has no job by design", async () => {
      const waiting = await Promise.all([
        orphan({ status: "WAITING_APPROVAL" }), orphan({ status: "PAUSED" }), orphan({ status: "PENDING" }), orphan({ status: "FAILED" }),
        orphan({ ownerFence: 0, ownerUntil: null }), // no worker ever had it: before the switch, or carried on without a job
        orphan({}, `pca_${randomUUID()}`), orphan({}, `pdr_${randomUUID()}`), orphan({}, `pex_${randomUUID()}`), orphan({}, `pr16_${randomUUID()}`),
        orphan({ ownerUntil: new Date(Date.now() + 60_000) }), // a worker waits for a computer: it owns the run meanwhile
      ]);
      const asked = await orphan();
      await db.approval.create({ data: { runId: asked, tenantId: seed.tenantId, type: "SPEND", description: "open question", status: "PENDING" } });
      await age(asked);
      const fresh = await orphan();
      await patch(fresh, { error: null }); // changed a moment ago
      const queued = await orphan();
      const job = await queue.runQueue.add("execute-run", { runId: queued, tenantId: seed.tenantId }, { delay: 600_000 });
      const all = [...waiting, asked, fresh, queued];
      const read = () => db.run.findMany({ where: { id: { in: all }, tenantId: seed.tenantId }, orderBy: { id: "asc" } });
      const before = await read();
      expect(await sweep()).toEqual({ requeued: 0, ended: 0 });
      expect(await read()).toEqual(before);
      await job.remove();
      await db.run.deleteMany({ where: { id: { in: all }, tenantId: seed.tenantId } });
    }, 60_000);

    it("queues an abandoned run once, also with two sweeps at once, and the run ends", async () => {
      const runId = await orphan();
      const results = await Promise.all([sweep(), sweep()]);
      expect(results.reduce((n, r) => n + r.requeued, 0)).toBe(1);
      const run = await waitFor(async () => { const r = await readRun(runId); return r.status === "COMPLETED" && r.ownerUntil === null && r; }, "run COMPLETED");
      expect(run).toMatchObject({ ownerFence: 2, ownerSweeps: 0 });
      expect(loopMock).toHaveBeenCalledTimes(1);
    }, 60_000);

    it("gives up after three tries and closes the run and its steps", async () => {
      const runId = await orphan({ ownerSweeps: 3 });
      await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "work", status: "RUNNING", reasoning: "", startedAt: old() } });
      expect(await sweep()).toEqual({ requeued: 0, ended: 1 });
      expect(await readRun(runId)).toMatchObject({ status: "FAILED", error: sweeper.RUN_ORPHANED, ownerFence: 2, ownerSweeps: 0, ownerUntil: null });
      expect((await steps(runId)).map((s) => s.status)).toEqual(["FAILED"]);
    }, 60_000);

    it("does not end a run that somebody continued meanwhile", async () => {
      const runId = await orphan({ ownerSweeps: 3 });
      expect(await owner.endOrphan(seed.tenantId, runId, 1, { updatedAt: { lt: new Date(Date.now() - 60 * 60_000) } }, "x")).toBeNull();
      expect((await readRun(runId)).status).toBe("RUNNING");
      await patch(runId, { status: "CANCELLED" });
    }, 60_000);
  });

  it("a step rerun owns the run: refused beside a worker or a recovery, free again afterwards", async () => {
    const runId = await newRun();
    const fn = vi.fn(async () => "ran");
    const rerun = () => inTenant(() => owner.rerunAsOwner(seed.tenantId, runId, fn));
    expect((await take(runId)).kind).toBe("taken");
    await expect(rerun()).rejects.toMatchObject({ statusCode: 409, code: "RUN_BUSY" });
    await cutOff(runId);
    await expect(rerun()).rejects.toMatchObject({ statusCode: 409, code: "RUN_RECOVERING" });
    await patch(runId, { status: "FAILED" });
    await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "work", status: "RUNNING", reasoning: "", startedAt: new Date(), outsideActionAt: new Date() } });
    expect(fn).not.toHaveBeenCalled();
    // Cut off inside an outside action: said once, before anything runs again.
    await expect(rerun()).rejects.toMatchObject({ statusCode: 409, code: "RERUN_UNKNOWN" });
    expect((await steps(runId)).map((s) => s.status)).toEqual(["FAILED"]);
    expect(fn).not.toHaveBeenCalled();
    expect(await rerun()).toBe("ran");
    expect((await readRun(runId)).ownerUntil).toBeNull();
    await expect(owner.rerunAsOwner(other.tenantId, runId, fn)).rejects.toMatchObject({ statusCode: 404 });
    expect(fn).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("switch off: no column is written, nothing is swept, a crashed step is run again as before", async () => {
    vi.stubEnv("RUN_SINGLE_OWNER", "false");
    const runId = await newRun();
    // Odd stored data: a mark and an owner from a time when the switch was on.
    await patch(runId, { ownerFence: 4, ownerUntil: new Date(Date.now() + 600_000), ownerSweeps: 2 });
    const dead = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "work", status: "RUNNING", reasoning: "", startedAt: new Date(), transcript: saved, outsideActionAt: new Date(1_000) } });
    loopMock.mockImplementation(async ({ govContext, resumeMessages }: LoopArgs) => {
      expect([govContext.assertResumeClaim, resumeMessages]).toEqual([undefined, undefined]);
      await callProbe(govContext);
      return answer("done", 0.01);
    });
    const owned = await readRun(runId);
    await enqueue(runId);
    const run = await waitFor(async () => { const r = await readRun(runId); return r.status === "COMPLETED" && r; }, "run COMPLETED");
    expect([run.ownerFence, run.ownerUntil, run.ownerSweeps]).toEqual([4, owned.ownerUntil, 2]);
    expect(await steps(runId)).toMatchObject([{ id: dead.id, status: "RUNNING", outsideActionAt: new Date(1_000) }, { status: "COMPLETED", outsideActionAt: null }]);
    expect(send).toHaveBeenCalledTimes(1);
    const fn = vi.fn(async () => 1);
    expect(await owner.rerunAsOwner(seed.tenantId, runId, fn)).toBe(1);
    expect(await tenant.runWithoutTenant("test", () => sweeper.sweepAbandonedRuns())).toEqual({ requeued: 0, ended: 0 });
  }, 60_000);
});
