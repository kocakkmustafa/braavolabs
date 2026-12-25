/**
 * BRA-335 PR-3: when a run starts a new pass (pause-resume, retry, redelivery after a crash, hand-over-continue) the run total starts from
 * the amounts of ALL step rows of that run (any status), never only from COMPLETED + approval-parked ones. A row's part that the start
 * already counted is not added a second time by the step that carries that row (taken-over row, row finished by another worker); what is
 * added to the row after the start is never lost.
 * Real Postgres; only the agent loop is scripted. The REAL runner (`processRun`) is driven through the captured BullMQ processor (no Redis).
 * Groups: [NEW] red before the change · [KEEP] green today and must stay (no double counting on the success paths).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
const h = vi.hoisted(() => ({ processor: null as null | ((job: unknown) => Promise<void>), events: [] as string[] }));
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../lib/queue", () => ({
  runQueue: { add: vi.fn() },
  scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown) => Promise<void>) => { h.processor = p; return { close: async () => undefined }; },
  closeWorkers: async () => undefined,
}));
vi.mock("../../lib/runEvents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runEvents")>();
  return { ...actual, publishRunEvent: async (runId: string, ev: { type: string }) => { h.events.push(ev.type); return actual.publishRunEvent(runId, ev as never); } };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const d = hasTestDb ? describe : describe.skip;
type LoopParams = { resumeMessages?: unknown[]; govContext: { onPaid?: (d: number) => unknown; runStepId: string; runId: string } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (cost: number) => ({ finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: cost, totalToolCalls: 0 });
const checkpointOf = (messages: unknown[], cost: number) => ({ messages, turn: 1, toolUseMode: "native", costSoFarUsd: cost, systemPromptHash: "h", truncated: false });
const PAUSED_MESSAGES = [
  { role: "user", content: "work" },
  { role: "assistant", content: "working", toolCalls: [{ id: "c1", name: "paid_x", argumentsJson: '{"q":"a"}' }] },
  { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: "Action paused — waiting for spend approval (approval id AP)" }) },
];

d("BRA-335 PR-3: the run total of a new pass starts from every step row of the run", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let agentId: string;
  let prisma: typeof import("../../lib/db").prisma;
  let HandoffInterrupt: typeof import("../../modules/agent/claude").HandoffInterrupt;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  let buildResumeClaimMarker: typeof import("../../modules/pipeline/approval-resume").buildResumeClaimMarker;
  let PARK_WAIT: { maxMs: number; pollMs: number; runningWindowMs: number };
  const cleanups: Array<() => void> = [];
  // one spy on runStep.findMany for the whole file (like the updateMany spy of the PR-2 tests): counts calls, runs a one-shot hook before the claim lookup
  let claimHook: { hook: () => Promise<void>; stepIndex?: number } | null = null;
  // R7: how many times the claim lookup of a step index ran (the pass polls it while it waits for a row that another worker holds)
  const claimLookups: Record<number, number> = {};
  let findManyCalls = 0;

  const setSteps = (names: Array<{ name: string; order: number }>) =>
    db.pipeline.update({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: names.map((s) => ({ ...s, agentRole: "worker" })) as never } });
  const newRun = async (o: { status?: "RUNNING" | "PENDING"; state?: "RUNNING" | null; cost?: number | null; budget?: number } = {}) => {
    const runId = await seedRun(db, seed, o.status ?? "RUNNING", o.state ?? null);
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: o.budget ?? 50, input: { task: "t" }, ...(o.cost !== undefined ? { costUsd: o.cost } : {}) } });
    return runId;
  };
  const viaRun = (tenantId: string) => ({ run: { tenantId } });
  const rowsOf = (runId: string) => db.runStep.findMany({ where: { runId, ...viaRun(seed.tenantId) }, orderBy: [{ stepIndex: "asc" }, { createdAt: "asc" }] });
  const rowSum = async (runId: string) => (await rowsOf(runId)).reduce((a, r) => a + Number(r.costUsd ?? 0), 0);
  const runRow = (runId: string) => db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } });
  const addRow = (runId: string, o: { stepIndex: number; name: string; status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED"; cost: number | null; output?: unknown; transcript?: unknown; startedAt?: Date }) =>
    db.runStep.create({
      data: {
        runId, agentId, stepIndex: o.stepIndex, name: o.name, status: o.status, reasoning: "", input: {} as never,
        ...(o.cost === null ? {} : { costUsd: o.cost }),
        ...(o.output !== undefined ? { output: o.output as never } : {}),
        ...(o.transcript !== undefined ? { transcript: o.transcript as never } : {}),
        startedAt: o.startedAt ?? new Date(),
        ...(o.status === "COMPLETED" || o.status === "FAILED" ? { completedAt: new Date() } : {}),
      },
    });
  const mkApproval = (runId: string, status: "PENDING" | "APPROVED") =>
    db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status, description: "gate", tenantId: seed.tenantId, metadata: { toolName: "paid_x", input: { q: "a" } }, ...(status === "APPROVED" ? { decidedAt: new Date() } : {}) } });
  /** What the retry endpoint writes in the same transaction: a person started the run again. */
  const retried = (runId: string) =>
    db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "p", action: "run.retry", resource: "run", resourceId: runId } });
  const approve = (id: string) => db.approval.update({ where: { id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedAt: new Date() } });
  /** One runner pass = one delivery of the run's job (the real `processRun`, through the captured BullMQ processor). */
  const pass = async (runId: string, job: { id?: string; attemptsMade?: number } = {}) => {
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const attemptsMade = job.attemptsMade ?? 0;
    await runWithoutTenant("test", () => h.processor!({ id: job.id ?? `j-${randomUUID()}`, data: { runId, tenantId: seed.tenantId }, attemptsMade, attemptsStarted: attemptsMade + 1 }));
  };
  const park = (runId: string, approvalId: string, cost: number) => async (p: LoopParams) => {
    await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, cost) as never } });
    throw new ApprovalPauseInterrupt(runId, [approvalId], cost);
  };
  const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 20_000): Promise<T> => {
    const t0 = Date.now();
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`); await sleep(25); }
  };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "seed335");
    other = await seedTenant(db, "seed335o");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    ({ prisma } = await import("../../lib/db"));
    ({ HandoffInterrupt, ApprovalPauseInterrupt } = await import("../../modules/agent/claude"));
    ({ buildResumeClaimMarker, PARK_WAIT } = (await import("../../modules/pipeline/approval-resume")) as never);
    const realFindMany = prisma.runStep.findMany.bind(prisma.runStep) as (a: unknown) => Promise<unknown>;
    vi.spyOn(prisma.runStep, "findMany").mockImplementation(((args: { where?: { status?: { in?: string[] }; stepIndex?: number } ; orderBy?: unknown }) => {
      findManyCalls++;
      const h2 = claimHook;
      const inList = args?.where?.status?.in;
      const idx = args?.where?.stepIndex;
      if (typeof idx === "number" && Array.isArray(inList) && inList.includes("RUNNING") && inList.includes("PENDING") && args.orderBy) claimLookups[idx] = (claimLookups[idx] ?? 0) + 1;
      if (h2 && Array.isArray(inList) && inList.includes("RUNNING") && inList.includes("PENDING") && args.orderBy && (h2.stepIndex === undefined || args.where?.stepIndex === h2.stepIndex)) {
        claimHook = null;
        return h2.hook().then(() => realFindMany(args));
      }
      return realFindMany(args);
    }) as never);
    const runner = await import("../../modules/pipeline/runner");
    runner.initPipelineRunner();
    if (!h.processor) throw new Error("runner processor not captured");
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    loopMock.mockReset();
    h.events.length = 0;
    delete process.env.EXACT_ACTION_APPROVAL;
    delete process.env.JOB_STATE_DUAL_WRITE;
    PARK_WAIT.maxMs = 8000; PARK_WAIT.pollMs = 25; PARK_WAIT.runningWindowMs = 60_000;
    await setSteps([{ name: "work", order: 0 }]);
  });
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); delete process.env.EXACT_ACTION_APPROVAL; delete process.env.JOB_STATE_DUAL_WRITE; claimHook = null; for (const k of Object.keys(claimLookups)) delete claimLookups[Number(k)]; });

  it("BRA-358: the report can spend only what work left in the run", async () => {
    await setSteps([{ name: "work", order: 0 }, { name: "report", order: 1 }]);
    const runId = await newRun({ budget: 1 });
    loopMock.mockResolvedValueOnce(ok(0.15)).mockImplementationOnce(async (p: { budgetUsd: number }) => ok(p.budgetUsd));
    await pass(runId);
    expect(loopMock.mock.calls[1][0].budgetUsd).toBeCloseTo(0.85, 6);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(1, 6);
    expect(await rowSum(runId)).toBeCloseTo(1, 6);
  });

  it("BRA-358: only active siblings share the remainder after a restored step", async () => {
    await setSteps([{ name: "done", order: 0 }, { name: "a", order: 0 }, { name: "b", order: 0 }]);
    const runId = await newRun({ budget: 1 });
    await addRow(runId, { stepIndex: 0, name: "done", status: "COMPLETED", cost: 0.1, output: {} });
    loopMock.mockImplementation(async (p: { budgetUsd: number }) => ok(p.budgetUsd));
    await pass(runId);
    expect(loopMock.mock.calls.map(([p]) => p.budgetUsd)).toEqual([0.45, 0.45]);
    expect(await rowSum(runId)).toBeCloseTo(1, 6);
  });

  // ───────────── [NEW] (1) a: pause at a turn boundary → resume ─────────────
  it("[NEW] (1) a: pause → resume: the run total is >= leg 1 + leg 2 (equal here), and the cost-anomaly stop fires on the REAL total (budget 1, threshold 20% unchanged)", async () => {
    await setSteps([{ name: "work", order: 0 }, { name: "report", order: 1 }]);
    const runId = await newRun({ budget: 1 });
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.15); throw new HandoffInterrupt(runId, "PAUSED", null, 0.15); });
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.15, 6);
    loopMock.mockImplementationOnce(async () => ok(0.15)); // leg 2 of the same step (a new row: no approval park)
    await pass(runId);
    const run = await runRow(runId);
    expect(Number(run.costUsd)).toBeGreaterThanOrEqual(0.3 - 1e-6);
    expect(Number(run.costUsd)).toBeCloseTo(0.3, 6);
    expect(run.status).toBe("FAILED"); // 0.30 > 20% of 1.00: stopped before the next group
    expect(String(run.error)).toMatch(/exceeds/);
    expect(loopMock).toHaveBeenCalledTimes(2); // "report" never started
  });

  // ───────────── [NEW] (2) b: a step that failed → retry ─────────────
  it("[NEW] (2) b: the cost of the FAILED row is in the start of the retry: total = failed 0.4 + retry 0.1", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.4); throw new Error("provider chain exhausted"); });
    await pass(runId);
    const failed = await runRow(runId);
    expect(failed.status).toBe("FAILED");
    expect(Number(failed.costUsd)).toBeCloseTo(0.4, 6);
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "RUNNING", error: null, completedAt: null } }); // the retry endpoint's effect on the run
    await retried(runId);
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId);
    const run = await runRow(runId);
    expect(Number(run.costUsd)).toBeCloseTo(0.5, 6);
    expect(await rowSum(runId)).toBeCloseTo(0.5, 6);
  });

  // ───────────── [NEW] (3) c: crash in the middle of a step → job redelivered ─────────────
  it("[NEW] (3) c: the process dies mid-step (a provider that never returns, PR-2 pattern): the new pass starts from the crashed row's live base: total = 0.3 + 0.2", async () => {
    const runId = await newRun();
    let release!: (e: Error) => void;
    const hang = new Promise<never>((_, rej) => { release = rej; });
    hang.catch(() => undefined);
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); p.govContext.onPaid?.(0.1); p.govContext.onPaid?.(0.1); return hang; });
    const dead = pass(runId);
    dead.catch(() => undefined);
    await waitFor(async () => { const r = (await rowsOf(runId))[0]; return r && Math.abs(Number(r.costUsd ?? 0) - 0.3) < 1e-6; }, "live base 0.3 on the crashed row");
    loopMock.mockImplementationOnce(async () => ok(0.2));
    await pass(runId); // the redelivery (the dead job never finishes)
    const run = await runRow(runId);
    expect(Number(run.costUsd)).toBeCloseTo(0.5, 6);
    release(new Error("test cleanup: the dead job is released"));
    await dead.catch(() => undefined);
  }, 30_000);

  // ───────────── [NEW] (8) h: hand-over → continue (leg row left PENDING, continuation on a new row) ─────────────
  it("[NEW] (8) h: the leg the hand-over cut off + the continuation: total = 0.3 + 0.2 (same row-based path as a: no hand-over ledger is created here)", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.3); throw new HandoffInterrupt(runId, "PAUSED", null, 0.3); });
    await pass(runId);
    loopMock.mockImplementationOnce(async () => ok(0.2));
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.5, 6);
  });

  // ───────────── [NEW] N3: never below what the previous pass wrote; unreadable amounts ─────────────
  it("[NEW] N3: the start is never below the total the previous pass wrote (0.9) even when the rows hold less (0.3): total = 0.9 + 0.1", async () => {
    const runId = await newRun({ cost: 0.9 });
    await addRow(runId, { stepIndex: 5, name: "old", status: "FAILED", cost: 0.3 });
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(1.0, 6);
  });

  it("[NEW] (7) an unreadable amount (NaN, negative, empty) never lowers or poisons the start: rows 0.2 + NaN + (-0.5) + empty, leg 0.1 -> 0.3", async () => {
    const runId = await newRun();
    const good = await addRow(runId, { stepIndex: 5, name: "good", status: "FAILED", cost: 0.2 });
    const nan = await addRow(runId, { stepIndex: 6, name: "nan", status: "FAILED", cost: 0.1 });
    const neg = await addRow(runId, { stepIndex: 7, name: "neg", status: "FAILED", cost: 0.1 });
    await addRow(runId, { stepIndex: 8, name: "empty", status: "FAILED", cost: null });
    await db.$executeRaw`UPDATE run_steps SET cost_usd = 'NaN' WHERE id = ${nan.id}`;
    await db.$executeRaw`UPDATE run_steps SET cost_usd = -0.5 WHERE id = ${neg.id}`;
    void good;
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId);
    const total = Number((await runRow(runId)).costUsd);
    expect(Number.isFinite(total)).toBe(true);
    expect(total).toBeCloseTo(0.3, 6);
  });

  // ───────────── [NEW] (6) other tenant / other run ─────────────
  it("[NEW] (6) a row of another run (same tenant) and of a run of another tenant never counts; the start reads this run's rows only", async () => {
    const runId = await newRun();
    const sameTenantOther = await newRun();
    const otherTenantRun = await seedRun(db, other, "RUNNING");
    await db.agent.create({ data: { id: randomUUID(), companyId: other.companyId, name: "W", role: "worker", systemPrompt: "s", tools: [], autonomy: "AUTONOMOUS" } }).catch(() => undefined);
    await addRow(runId, { stepIndex: 5, name: "mine", status: "FAILED", cost: 0.2 });
    await addRow(sameTenantOther, { stepIndex: 5, name: "x", status: "FAILED", cost: 7 });
    await db.runStep.create({ data: { runId: otherTenantRun, stepIndex: 5, name: "y", status: "FAILED", reasoning: "", input: {} as never, costUsd: 9, startedAt: new Date(), completedAt: new Date() } });
    const mod = (await import("../../modules/pipeline/step-cost")) as unknown as { readRunCostSeed: (runId: string, tenantId: string) => Promise<{ totalUsd: number }> };
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    expect((await runWithoutTenant("test", () => mod.readRunCostSeed(runId, seed.tenantId))).totalUsd).toBeCloseTo(0.2, 6);
    expect((await runWithoutTenant("test", () => mod.readRunCostSeed(otherTenantRun, seed.tenantId))).totalUsd).toBe(0); // wrong tenant for that run: nothing
    expect((await runWithoutTenant("test", () => mod.readRunCostSeed(otherTenantRun, other.tenantId))).totalUsd).toBeCloseTo(9, 6);
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.3, 6);
  });

  it("[NEW] the start is ONE bounded query for a run with many rows (aggregated in the database, not one row fetched per step row)", async () => {
    const runId = await newRun();
    await db.runStep.createMany({ data: Array.from({ length: 300 }, (_, i) => ({ runId, stepIndex: 100 + i, name: `m${i}`, status: "FAILED" as const, reasoning: "", input: {} as never, costUsd: 0.001, startedAt: new Date(), completedAt: new Date() })) });
    const mod = (await import("../../modules/pipeline/step-cost")) as unknown as { readRunCostSeed: (runId: string, tenantId: string) => Promise<{ totalUsd: number }> };
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const before = findManyCalls;
    const t0 = Date.now();
    const r = await runWithoutTenant("test", () => mod.readRunCostSeed(runId, seed.tenantId));
    const ms = Date.now() - t0;
    expect(r.totalUsd).toBeCloseTo(0.3, 6);
    const fetched = findManyCalls - before;
    expect(fetched).toBeLessThanOrEqual(1); // at most the one small query for the rows that can be carried (PENDING/RUNNING)
    console.info(`BRA-335 PR-3: seed of a 300-row run in ${ms} ms`);
  });

  // ───────────── [KEEP] (4) i: a plain run is unchanged ─────────────
  it("[KEEP] (4) i: a plain run (nothing interrupted): total, row amounts and event counts are what they always were", async () => {
    await setSteps([{ name: "work", order: 0 }, { name: "report", order: 1 }]);
    const runId = await newRun();
    loopMock.mockImplementationOnce(async () => ok(0.1)).mockImplementationOnce(async () => ok(0.2));
    await pass(runId);
    const run = await runRow(runId);
    expect(run.status).toBe("COMPLETED");
    expect(Number(run.costUsd)).toBeCloseTo(0.3, 6);
    expect(await rowSum(runId)).toBeCloseTo(0.3, 6);
    expect((await rowsOf(runId)).map((r) => Number(r.costUsd))).toEqual([0.1, 0.2]);
    expect(h.events.filter((e) => e === "STEP_COMPLETED")).toHaveLength(2);
    expect(h.events.filter((e) => e === "RUN_COMPLETED")).toHaveLength(1);
  });

  // ───────────── [KEEP] (4) d, e: approval park → resume on its own row; re-park ─────────────
  it("[KEEP] (4) d: park for approval (0.2) → resume on its own row (+0.1): total = 0.3, one row, rows = total", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await newRun();
    const ap = await mkApproval(runId, "PENDING");
    loopMock.mockImplementationOnce(park(runId, ap.id, 0.2));
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.2, 6);
    await approve(ap.id);
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId);
    const run = await runRow(runId);
    expect(Number(run.costUsd)).toBeCloseTo(0.3, 6);
    expect(await rowsOf(runId)).toHaveLength(1);
    expect(await rowSum(runId)).toBeCloseTo(0.3, 6);
    expect(h.events.filter((e) => e === "STEP_COMPLETED")).toHaveLength(1);
  });

  it("[KEEP] (4) e: park (0.2) → resume → parks AGAIN (+0.1) → resume (+0.05): the total follows the row at every pass (0.2, 0.3, 0.35), never double", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await newRun();
    const ap1 = await mkApproval(runId, "PENDING");
    loopMock.mockImplementationOnce(park(runId, ap1.id, 0.2));
    await pass(runId);
    await approve(ap1.id);
    const ap2 = await mkApproval(runId, "PENDING");
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.1) as never } });
      throw new ApprovalPauseInterrupt(runId, [ap2.id], 0.1);
    });
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.3, 6);
    expect(Number((await rowsOf(runId))[0].costUsd)).toBeCloseTo(0.3, 6);
    await approve(ap2.id);
    loopMock.mockImplementationOnce(async () => ok(0.05));
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.35, 6);
    expect(await rowSum(runId)).toBeCloseTo(0.35, 6);
    expect(await rowsOf(runId)).toHaveLength(1);
  });

  // ───────────── takeover helpers (f) ─────────────
  /** A step parked with `prior` paid and APPROVED; then its row is claimed RUNNING by job-1's first attempt, whose worker died. */
  async function deadClaimedRow(prior: number) {
    process.env.EXACT_ACTION_APPROVAL = "true";
    process.env.JOB_STATE_DUAL_WRITE = "true";
    const runId = await newRun({ state: "RUNNING" });
    const ap = await mkApproval(runId, "PENDING");
    loopMock.mockImplementationOnce(park(runId, ap.id, prior));
    await pass(runId, { id: "job-1", attemptsMade: 0 });
    await approve(ap.id);
    const [row] = await rowsOf(runId);
    await db.runStep.update({ where: { id: row.id }, data: { status: "RUNNING", startedAt: new Date(), output: buildResumeClaimMarker(new Date(), "job-1#0", [ap.id], 0) as never } });
    return { runId, rowId: row.id };
  }
  /** `hook` runs once, right before the takeover looks for the paused row (i.e. AFTER the runner read the start of the pass). */
  const beforeClaim = (hook: () => Promise<void>, stepIndex?: number) => { claimHook = { hook, stepIndex }; };

  // ───────────── [KEEP] (5) f: taking over a dead worker's row ─────────────
  it("[KEEP] (5) f-eşit: the dead worker's row holds 0.4 when the pass starts and when it is taken over (P = S): the run total = 0.4 + this leg 0.1 = 0.5, not 0.9", async () => {
    const { runId, rowId } = await deadClaimedRow(0.4);
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId, { id: "job-1", attemptsMade: 1 });
    const run = await runRow(runId);
    expect(run.status).toBe("COMPLETED");
    expect(Number(run.costUsd)).toBeCloseTo(0.5, 6);
    const rows = await rowsOf(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(rowId);
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 6);
  });

  it("[KEEP] (5) f-arada-yazım: the old worker writes 0.05 more to the row AFTER the pass read its start and BEFORE the takeover (P = 0.45 > S = 0.4): total = real 0.55, the extra 0.05 is not lost", async () => {
    const { runId, rowId } = await deadClaimedRow(0.4);
    beforeClaim(async () => { await db.runStep.update({ where: { id: rowId }, data: { costUsd: 0.45 } }); });
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId, { id: "job-1", attemptsMade: 1 });
    const run = await runRow(runId);
    expect(Number(run.costUsd)).toBeCloseTo(0.55, 6);
    expect(Number((await rowsOf(runId))[0].costUsd)).toBeCloseTo(0.55, 6);
  });

  it("[KEEP] (5) f + failure exit: taken over (0.4), then the step FAILS after paying 0.1: the carried 0.4 is neither lost nor counted twice: total 0.5", async () => {
    const { runId } = await deadClaimedRow(0.4);
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); throw new Error("provider chain exhausted after the takeover"); });
    await pass(runId, { id: "job-1", attemptsMade: 1 });
    const run = await runRow(runId);
    expect(run.status).toBe("FAILED");
    expect(Number(run.costUsd)).toBeCloseTo(0.5, 6);
    expect(Number((await rowsOf(runId))[0].costUsd)).toBeCloseTo(0.5, 6);
  });

  // ───────────── [KEEP] (4) g: a sibling finished by another worker; this job carries the run ─────────────
  /** Parallel group {A, B}: A parked (prior 0.2, approved), B is RUNNING on the original worker; this job resumes A and waits for B. */
  async function groupWithRacingSibling(bAtStart: number | null) {
    process.env.EXACT_ACTION_APPROVAL = "true";
    await setSteps([{ name: "A", order: 0 }, { name: "B", order: 0 }]);
    const runId = await newRun({ cost: 0.2 + (bAtStart ?? 0) });
    const ap = await mkApproval(runId, "PENDING");
    const { executeStep } = await import("../../modules/pipeline/executor");
    const { runWithTenant } = await import("../../lib/tenant-context");
    loopMock.mockImplementationOnce(park(runId, ap.id, 0.2));
    await runWithTenant(seed.tenantId, () => executeStep(runId, { name: "A", agentRole: "worker", order: 0 }, 0, {}));
    await approve(ap.id);
    const bRow = bAtStart === null ? null : await addRow(runId, { stepIndex: 1, name: "B", status: "RUNNING", cost: bAtStart });
    return { runId, bRow };
  }
  /** The other worker's finish is written once this pass has SEEN B running and polled for it again (a condition, not a fixed delay; scheduled from the claim hook: no dependence on how fast the pass starts). */
  const finishB = (runId: string, bRowId: string | null, final: number, createdAtClaim = false) => {
    beforeClaim(async () => {
      let id = bRowId;
      if (createdAtClaim) id = (await addRow(runId, { stepIndex: 1, name: "B", status: "RUNNING", cost: 0.02 })).id;
      let stop = false;
      cleanups.push(() => { stop = true; });
      const seen = claimLookups[1] ?? 0; // includes the lookup that is running this hook
      void (async () => {
        const t0 = Date.now();
        while (!stop && (claimLookups[1] ?? 0) <= seen && Date.now() - t0 < 15_000) await sleep(10);
        if (stop) return;
        await db.runStep.update({ where: { id: id! }, data: { status: "COMPLETED", costUsd: final, completedAt: new Date(), output: { v: "b" } as never } }).catch(() => undefined);
      })();
    }, 1);
  };
  const resumeALoop = () => loopMock.mockImplementation(async (p: LoopParams) => {
    if (p.resumeMessages) return ok(0.1);
    throw new Error("unexpected fresh loop");
  });

  it("[KEEP] (4) g-eşit: B counted 0.05 at the start, finished at 0.15 by the other worker (C > S): this job adds C − S = 0.10; total = A 0.2 + 0.1 + B 0.15 = 0.45", async () => {
    const { runId, bRow } = await groupWithRacingSibling(0.05);
    resumeALoop();
    finishB(runId, bRow!.id, 0.15);
    await pass(runId);
    const run = await runRow(runId);
    expect(run.status).toBe("COMPLETED");
    expect(Number(run.costUsd)).toBeCloseTo(0.45, 6);
    expect(await rowSum(runId)).toBeCloseTo(0.45, 6);
  }, 30_000);

  it("[KEEP] (4) g, S = 0: B did not exist when the pass started (created RUNNING later, finished at 0.15): total = 0.2 + 0.1 + 0.15 = 0.45", async () => {
    const { runId } = await groupWithRacingSibling(null);
    resumeALoop();
    finishB(runId, null, 0.15, true); // B is born after the start: its row appears just before the claim lookup of B
    await pass(runId);
    const run = await runRow(runId);
    expect(run.status).toBe("COMPLETED");
    expect(Number(run.costUsd)).toBeCloseTo(0.45, 6);
  }, 30_000);

  it("[NEW] (4) g, C < S (impossible by raise-only writes, but if it happens): the added amount is 0, never negative: total >= the start 0.4 + A's leg 0.1", async () => {
    const { runId, bRow } = await groupWithRacingSibling(0.2);
    resumeALoop();
    finishB(runId, bRow!.id, 0.1);
    await pass(runId);
    const run = await runRow(runId);
    expect(Number(run.costUsd)).toBeGreaterThanOrEqual(0.5 - 1e-6);
  }, 30_000);
  // ───────────── R7: (2) b with a recorded total of 0 (the rows alone must carry the start) ─────────────
  it("[KEEP] (2) b0: same as (2) but the run's recorded total is 0 when the retry starts: the FAILED row alone gives the start: total = 0.4 + 0.1", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.4); throw new Error("provider chain exhausted"); });
    await pass(runId);
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "RUNNING", error: null, completedAt: null, costUsd: 0 } });
    await retried(runId);
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.5, 6);
  });

  // ───────────── R1: the known limit (today's behaviour is pinned; PR-4 closes it) ─────────────
  it("[KEEP] bilinen sınır: PR-4'te kapanır: recorded total 0.9 holds spend no row shows (rows 0.1), a crashed row holds 0.2 that the recorded total never saw, redelivery pays 0.1: the total is 1.0 (the real spend is 1.2: min(X, L) = 0.2 short)", async () => {
    const runId = await newRun({ cost: 0.9 });
    await addRow(runId, { stepIndex: 5, name: "old", status: "FAILED", cost: 0.1 });
    await addRow(runId, { stepIndex: 0, name: "work", status: "RUNNING", cost: 0.2 }); // the crashed worker's live base (no resume marker: a new row is opened)
    loopMock.mockImplementationOnce(async () => ok(0.1));
    await pass(runId);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(1.0, 6); // pinned as it is today; the real figure is 1.2
  });

  // ───────────── R3 (unit level; an end-to-end race cannot be built without a test hook in production code: a step row COMPLETED at the start is never handed back by the claim lookup, executor.ts:231-243) ─────────────
  it("[NEW] R3 (unit level): readRunCostSeed puts a COMPLETED row into `counted`, and netOfCounted then adds 0 for that row's finished amount", async () => {
    const runId = await newRun();
    const done = await addRow(runId, { stepIndex: 3, name: "done", status: "COMPLETED", cost: 0.15, output: { v: 1 } });
    const pend = await addRow(runId, { stepIndex: 4, name: "pend", status: "PENDING", cost: 0.2 });
    const mod = (await import("../../modules/pipeline/step-cost")) as unknown as {
      readRunCostSeed: (runId: string, tenantId: string) => Promise<{ totalUsd: number; counted: Map<string, number> }>;
      netOfCounted: (leg: number, portion: unknown, counted: unknown) => number;
    };
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const r = await runWithoutTenant("test", () => mod.readRunCostSeed(runId, seed.tenantId));
    expect(r.totalUsd).toBeCloseTo(0.35, 6);
    expect(r.counted.get(done.id)).toBeCloseTo(0.15, 6);
    expect(r.counted.get(pend.id)).toBeCloseTo(0.2, 6);
    expect(mod.netOfCounted(0.15, 0.15, r.counted.get(done.id))).toBeCloseTo(0, 9);
  });

  // ───────────── R2: every exit of a taken-over row keeps `priorPortionUsd` (a deleted field double counts the carried amount) ─────────────
  it("[KEEP] R2 d2 (executor, cut and re-parked): taken over (0.4), cut at a turn boundary after paying 0.1, re-parked: total = 0.5", async () => {
    const { runId } = await deadClaimedRow(0.4);
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); throw new HandoffInterrupt(runId, "PAUSED", null, 0.1); });
    await pass(runId, { id: "job-1", attemptsMade: 1 });
    const run = await runRow(runId);
    expect(Number(run.costUsd)).toBeCloseTo(0.5, 6);
    expect(await rowSum(runId)).toBeCloseTo(0.5, 6);
  });

  it("[KEEP] R2 d3 (executor, parked again for a new approval): taken over (0.4), pays 0.1, parks for a second approval: total = 0.5", async () => {
    const { runId } = await deadClaimedRow(0.4);
    const ap2 = await mkApproval(runId, "PENDING");
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      p.govContext.onPaid?.(0.1);
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.1) as never } });
      throw new ApprovalPauseInterrupt(runId, [ap2.id], 0.1);
    });
    await pass(runId, { id: "job-1", attemptsMade: 1 });
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.5, 6);
  });

  it("[KEEP] R2 d4 (executor, superseded park): taken over (0.4); a newer row of the step exists when the worker parks (0.1): the old row is closed as superseded; total = 0.5", async () => {
    const { runId } = await deadClaimedRow(0.4);
    const ap2 = await mkApproval(runId, "PENDING");
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      p.govContext.onPaid?.(0.1);
      await addRow(runId, { stepIndex: 0, name: "work", status: "FAILED", cost: null }); // a newer row of the same step
      throw new ApprovalPauseInterrupt(runId, [ap2.id], 0.1);
    });
    await pass(runId, { id: "job-1", attemptsMade: 1 });
    const rows = await rowsOf(runId);
    expect(rows.some((r) => String(r.error ?? "").includes("superseded"))).toBe(true);
    expect(Number((await runRow(runId)).costUsd)).toBeCloseTo(0.5, 6);
  });

  it("[KEEP] R2 d5 (runner, parallel group, ordinary branch): A of group {A, B} is taken over (0.4) and completes after paying 0.1, B pays 0.05: total = 0.55", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    process.env.JOB_STATE_DUAL_WRITE = "true";
    await setSteps([{ name: "A", order: 0 }, { name: "B", order: 0 }]);
    const runId = await newRun({ state: "RUNNING" });
    const ap = await mkApproval(runId, "PENDING");
    const { executeStep } = await import("../../modules/pipeline/executor");
    const { runWithTenant } = await import("../../lib/tenant-context");
    loopMock.mockImplementationOnce(park(runId, ap.id, 0.4));
    await runWithTenant(seed.tenantId, () => executeStep(runId, { name: "A", agentRole: "worker", order: 0 }, 0, {}));
    await approve(ap.id);
    const [row] = await rowsOf(runId);
    await db.runStep.update({ where: { id: row.id }, data: { status: "RUNNING", startedAt: new Date(), output: buildResumeClaimMarker(new Date(), "job-1#0", [ap.id], 0) as never } });
    loopMock.mockImplementation(async (p: LoopParams) => (p.resumeMessages ? ok(0.1) : ok(0.05)));
    await pass(runId, { id: "job-1", attemptsMade: 1 });
    const run = await runRow(runId);
    expect(run.status).toBe("COMPLETED");
    expect(Number(run.costUsd)).toBeCloseTo(0.55, 6);
    expect(await rowSum(runId)).toBeCloseTo(0.55, 6);
  }, 30_000);

  it.each([1, 2])("BRA-360: the stale worker leaves the winning run total alone (group size %i)", async (size) => {
    await setSteps(Array.from({ length: size }, (_, i) => ({ name: "work" + i, order: 0 })));
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({
        where: { id: p.govContext.runStepId, ...viaRun(seed.tenantId) },
        data: { status: "COMPLETED", costUsd: 0.1, completedAt: new Date() },
      });
      await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "COMPLETED", costUsd: 0.7 } });
      return ok(0.4);
    }).mockResolvedValue(ok(0.05));
    await pass(runId);
    const winner = await runRow(runId);
    expect(winner.status).toBe("COMPLETED");
    expect(Number(winner.costUsd)).toBeCloseTo(0.7, 6);
  });
});
