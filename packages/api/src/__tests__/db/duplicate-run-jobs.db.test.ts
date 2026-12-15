/**
 * BRA-211: two jobs for the SAME run must never execute a step twice. In production a second job can reach a run (a `/resume` that
 * enqueues while the first job is still alive, a sweeper re-add, a BullMQ redelivery). The guard is the STEP-CLAIM contract (BRA-227:
 * the step row is claimed by one delivery; the other stands down), NOT a run-level lock. Real Postgres + real BullMQ queue and
 * pipeline worker (concurrency 4, so both jobs run at the same time); only the agent loop is scripted, but it calls the REAL
 * executeTool. Skips unless TEST_DATABASE_URL and TEST_REDIS_URL are set.
 *
 *  (a) sequential pipeline, PENDING run, two jobs at once: every step handler runs exactly once, one paid call, one tool_calls
 *      row per step, the run COMPLETES once, the cost is written once.
 *  (c) parallel group: the group's steps run once each.
 *
 * Claim gate: if the second job read the run only after the first job had already written RUNNING, it saw a RUNNING run, which is
 * the unpinned case below, and the outcome depended on timing. A gate around the fresh-start claim guarantees both jobs read PENDING:
 * (a) holds the second job's claim until the first has finished its own, which exercises the `onlyIfStatus` guard deterministically;
 * (c) releases both claims together, which exercises the concurrent compare-and-set.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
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
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

type GateMode = "sequential" | "together";
const gate = vi.hoisted(() => {
  const g = {
    mode: "sequential" as GateMode,
    arrivals: 0,
    wins: 0,
    bothArrived: Promise.resolve(),
    resolveBoth: () => {},
    firstDone: Promise.resolve(),
    resolveFirstDone: () => {},
    reset(mode: GateMode) {
      g.mode = mode;
      g.arrivals = 0;
      g.wins = 0;
      g.bothArrived = new Promise<void>((r) => { g.resolveBoth = r; });
      g.firstDone = new Promise<void>((r) => { g.resolveFirstDone = r; });
    },
  };
  g.reset("sequential");
  return g;
});
vi.mock("../../modules/run/write-lifecycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/run/write-lifecycle")>();
  const timeout = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  return {
    ...actual,
    writeLifecycle: async (...args: Parameters<typeof actual.writeLifecycle>) => {
      const [, , to, , guard] = args;
      // only the fresh-start claim (PENDING -> RUNNING with the single-winner guard) is gated
      if (to !== "RUNNING" || !guard?.onlyIfStatus?.includes("PENDING")) return actual.writeLifecycle(...args);
      const order = ++gate.arrivals;
      if (gate.arrivals >= 2) gate.resolveBoth();
      const claim = async () => {
        const won = await actual.writeLifecycle(...args);
        if (won) gate.wins++;
        return won;
      };
      if (gate.mode === "together") {
        await Promise.race([gate.bothArrived, timeout(10_000)]);
        return claim();
      }
      if (order === 1) {
        await Promise.race([gate.bothArrived, timeout(10_000)]);
        try { return await claim(); } finally { gate.resolveFirstDone(); }
      }
      await gate.firstDone;
      return claim();
    },
  };
});

const dRedis = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;
const viaRun = (tenantId: string) => ({ run: { tenantId } });

const freeHandler = vi.fn();
const paidHandler = vi.fn();
const tool = (name: string, handler: (...a: unknown[]) => unknown) => ({
  name,
  description: "probe tool (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { riskLevel: "low" as const },
  handler: (...a: unknown[]) => handler(...a),
});

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const HOOK_MS = 120_000;
dRedis("BRA-211: two concurrent jobs for one run execute every step once (step-claim contract, real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let enqueueRun: (id: string) => Promise<string>;
  let closeWorkers: () => Promise<void>;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  let stepsRun: string[];
  let releaseQueueLock: () => Promise<void>;

  beforeAll(async () => { releaseQueueLock = await acquireRealQueueLock(TEST_REDIS_URL!); }, 300_000);
  afterAll(async () => { await releaseQueueLock?.(); });
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "dupjobs");
    const { randomUUID } = await import("node:crypto");
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    const registry = await import("../../modules/agent/registry");
    registry.registerTool(tool("dup_free_probe", freeHandler) as never);
    registry.registerTool(tool("dup_paid_probe", paidHandler) as never);
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    const runner = await import("../../modules/pipeline/runner");
    ({ enqueueRun } = runner);
    ({ closeWorkers } = await import("../../lib/queue"));
    // production runs several worker processes/replicas: both jobs of one run are live at the same time
    process.env.RUN_WORKER_CONCURRENCY = "4";
    runner.initPipelineRunner();
  }, HOOK_MS);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  }, HOOK_MS);

  beforeEach(() => {
    gate.reset("sequential");
    stepsRun = [];
    freeHandler.mockReset();
    freeHandler.mockResolvedValue({ ok: true });
    paidHandler.mockReset();
    paidHandler.mockResolvedValue({ ok: true });
    loopMock.mockReset();
    loopMock.mockImplementation(async (params: { govContext: Record<string, unknown> }) => {
      const row = await db.runStep.findUniqueOrThrow({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, select: { name: true } });
      stepsRun.push(row.name);
      const paid = row.name === "buy" || row.name === "B";
      const name = paid ? "dup_paid_probe" : "dup_free_probe";
      // hold the step long enough for the second job to reach it while the first is still inside it
      await new Promise((r) => setTimeout(r, 500));
      const res = await executeToolFn(name, { q: row.name }, params.govContext as never);
      return {
        finalContent: "done",
        turns: [{ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: paid ? 0.01 : 0, stopReason: "tool_calls", toolCalls: [{ id: "c1", name, input: { q: row.name }, output: res.output, durationMs: res.durationMs, ...(res.toolCallId ? { toolCallId: res.toolCallId } : {}) }] }],
        totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: paid ? 0.01 : 0, totalToolCalls: 1,
      };
    });
  });

  async function twoJobs(steps: Array<{ name: string; order: number }>, status: "PENDING" | "RUNNING", mode: GateMode = "sequential") {
    gate.reset(mode);
    await db.pipeline.update({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: steps.map((s) => ({ ...s, agentRole: "worker" })) as never } });
    const runId = await seedRun(db, seed, status);
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 1, input: { task: "do it" } } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    // two separate BullMQ jobs (distinct job ids), same runId, enqueued at the same moment
    const ids = await Promise.all([0, 1].map(() => runWithTenant(seed.tenantId, () => enqueueRun(runId))));
    expect(new Set(ids).size).toBe(2);
    return runId;
  }
  const completedLogs = (runId: string) => db.activityLog.count({ where: { tenantId: seed.tenantId, action: "run.completed", resourceId: runId } });
  async function expectOnce(runId: string, names: string[], paidStep: string, paidCost: number) {
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "COMPLETED", "run COMPLETED");
    await new Promise((r) => setTimeout(r, 1500)); // a second executor, if any, would act now
    expect(gate.arrivals, "both jobs read the run as PENDING and reached the single-winner claim").toBe(2);
    expect(gate.wins, "exactly one job won the claim").toBe(1);
    for (const n of names) {
      expect(stepsRun.filter((s) => s === n), `handler of step ${n}`).toHaveLength(1);
      const rows = await db.runStep.findMany({ where: { runId, name: n, ...viaRun(seed.tenantId) } });
      expect(rows, `run_steps rows of ${n}`).toHaveLength(1);
      expect(await db.toolCall.count({ where: { runStepId: rows[0].id } }), `tool_calls of ${n}`).toBe(1);
    }
    expect(freeHandler).toHaveBeenCalledTimes(names.length - (names.includes(paidStep) ? 1 : 0));
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(await db.toolCall.count({ where: { toolName: "dup_paid_probe", runStep: { runId } } })).toBe(1);
    expect(await completedLogs(runId)).toBe(1);
    const run = await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } });
    expect(Number(run.costUsd)).toBeCloseTo(paidCost, 6); // written once, not doubled
    const stepCost = (await db.runStep.findMany({ where: { runId, ...viaRun(seed.tenantId) } })).reduce((s, r) => s + Number(r.costUsd ?? 0), 0);
    expect(stepCost).toBeCloseTo(paidCost, 6);
  }

  it("(a) sequential pipeline, PENDING run, two jobs at once: each step handler, the paid call and the tool_calls row run once; the run COMPLETES once", async () => {
    const runId = await twoJobs([{ name: "fetch", order: 0 }, { name: "buy", order: 1 }, { name: "report", order: 2 }], "PENDING");
    await expectOnce(runId, ["fetch", "buy", "report"], "buy", 0.01);
  }, 90_000);

  // YENI-49 / BRA-211b: a second job for a run that is ALREADY RUNNING under a live worker (fresh heartbeat on the run row)
  // stands down without a single write. (A crashed run's redelivery is still taken over once the heartbeat is stale:
  // run-ownership.db.test.ts; run-total-seed.db.test.ts pins that a redelivery opens a new row over a crashed RUNNING row.)
  it("(b2) second job arrives while the first is RUNNING the run: single execution, one paid call, one tool_calls row per step, the loser writes nothing", async () => {
    const steps = [{ name: "fetch", order: 0 }, { name: "buy", order: 1 }, { name: "report", order: 2 }];
    await db.pipeline.update({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: steps.map((s) => ({ ...s, agentRole: "worker" })) as never } });
    const runId = await seedRun(db, seed, "PENDING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 1, input: { task: "do it" } } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    const first = await runWithTenant(seed.tenantId, () => enqueueRun(runId));
    // the first job is inside its first step: the run is RUNNING and owned
    await waitFor(async () => stepsRun.length >= 1, "first job inside a step");
    const owned = await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId }, select: { status: true, ownerWorkerId: true, heartbeatAt: true } });
    expect(owned.status).toBe("RUNNING");
    expect(owned.ownerWorkerId).toBeTruthy();
    expect(owned.heartbeatAt).not.toBeNull();
    const second = await runWithTenant(seed.tenantId, () => enqueueRun(runId));
    expect(second).not.toBe(first);
    await expectOnce(runId, ["fetch", "buy", "report"], "buy", 0.01);
    // the loser wrote nothing: exactly one row per step (no re-opened row), exactly one start, and the owner is released at the end
    expect(await db.runStep.count({ where: { runId, ...viaRun(seed.tenantId) } })).toBe(3);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "run.execute", resourceId: runId } })).toBe(1);
    expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId }, select: { ownerWorkerId: true } })).ownerWorkerId).toBeNull();
  }, 90_000);

  it("(c) parallel group {A, B} then report, two jobs at once: every group step runs once", async () => {
    const runId = await twoJobs([{ name: "A", order: 0 }, { name: "B", order: 0 }, { name: "report", order: 1 }], "PENDING", "together");
    await expectOnce(runId, ["A", "B", "report"], "B", 0.01);
  }, 90_000);
});
