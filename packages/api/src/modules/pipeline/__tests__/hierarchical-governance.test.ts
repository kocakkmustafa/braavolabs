/**
 * BRA-111 — the HIERARCHICAL runner is governed like a sequential run.
 *   - "Durdur": a paused / cancelled / approval-waiting run starts no new delegation and is never
 *     finalized by the runner; a turn-boundary interrupt is not a failure.
 *   - the five risk stops (hard stop, loop, cost anomaly, spam, brand) + job budget run before every
 *     delegation through the real governance engine, same as the sequential runner's per-group check.
 *   - manager and worker loops get a govContext (tool calls recorded + approval-gated on their run-step).
 * Real governance engine and real runner; persistence and agent loops are synthetic.
 * NOT covered: a real manager LLM, a real database, BullMQ (see hierarchical-governed-tools.test.ts for the
 * real executeTool approval gate on this path).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runAgentLoopMock = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", () => ({ runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a) }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

const prismaMock = vi.hoisted(() => ({
  agent: { findUnique: vi.fn() },
  run: { update: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  runStep: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  approval: { findFirst: async () => null, findMany: async () => [] }, $queryRaw: async () => [], // no open approval
  activityLog: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  toolCall: { findMany: vi.fn() },
}));
// BRA-212: the governance engine reads the run via a tenant-scoped findFirst (include.steps); route it to the findUnique fake these tests already drive.
vi.mock("../../../lib/db", () => ({ tenantTx: (fn: (tx: unknown) => unknown) => fn(prismaMock), prisma: { ...prismaMock, run: { ...prismaMock.run, findFirst: (a: any) => (a?.include?.steps ? prismaMock.run.findUnique(a) : prismaMock.run.findFirst(a)) } } }));

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../hierarchical", () => ({
  buildManagerContext: () => "team context",
  loadWorkers: async () => [],
  recordManagerDispatch: (...a: unknown[]) => dispatchMock(...a),
  resolveWorker: async () => ({ id: "worker-1", name: "Researcher", systemPrompt: "w", tools: [], model: "m", companyId: "co-1", autonomy: "SUPERVISED" }),
  trackDelegation: () => {},
  clearDelegationCounter: () => {},
}));

import { processHierarchicalRun } from "../hierarchical-runner";
import { getTool } from "../../agent/registry";

const loopResult = (cost: number) => ({
  finalContent: "done", turns: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: cost, totalToolCalls: 0,
});

function runRow(patch: Record<string, unknown> = {}) {
  return {
    id: "run-1", status: "RUNNING", budgetUsd: null, jobBudget: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps: [],
    pipeline: { company: { id: "co-1", tenantId: "tenant-1" } },
    ...patch,
  };
}

const pipeline = { id: "p-1", companyId: "co-1", managerAgentId: "mgr-1", maxDelegationDepth: 3 } as never;
const interrupt = () => Object.assign(new Error("interrupted"), { name: "HandoffInterrupt" });

const workerLoops = () => runAgentLoopMock.mock.calls.filter((c) => !(c[0] as { toolNames: string[] }).toolNames.includes("delegate")).length;
const managerLoops = () => runAgentLoopMock.mock.calls.length - workerLoops();
const terminalWrites = () => prismaMock.run.updateMany.mock.calls.map((c) => (c[0] as { data: { status?: string } }).data.status).filter((s) => s === "FAILED" || s === "COMPLETED");
const stepRows = () => prismaMock.runStep.create.mock.calls.map((c) => (c[0] as { data: { name: string } }).data.name);

async function delegations(n: number, between?: (i: number) => void) {
  const results: unknown[] = [];
  runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
    if (cfg.toolNames.includes("delegate")) {
      const delegate = getTool("delegate")!;
      for (let i = 0; i < n; i++) {
        between?.(i);
        results.push(await delegate.handler({ agentId: "worker-1", task: `task ${i}` }));
      }
    }
    return loopResult(0.5);
  });
  await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
  return results;
}

beforeEach(() => {
  vi.clearAllMocks();
  runAgentLoopMock.mockReset();
  dispatchMock.mockResolvedValue({ kind: "start", id: "mgr-step-1", startedAt: new Date() });
  prismaMock.agent.findUnique.mockResolvedValue({ id: "mgr-1", companyId: "co-1", name: "Mgr", systemPrompt: "m", tools: [], model: "m", autonomy: "BALANCED" });
  prismaMock.run.findUnique.mockResolvedValue(runRow());
  prismaMock.run.update.mockResolvedValue({});
  // The external-stop read is tenant-scoped (findFirst, select { status } only); the tests below drive it through
  // run.findUnique. Every other findFirst (lifecycle writer, resume plan) keeps the plain RUNNING answer.
  prismaMock.run.findFirst.mockImplementation(async (args: { select?: Record<string, unknown> }) => {
    const keys = Object.keys(args?.select ?? {});
    return keys.length === 1 && keys[0] === "status" ? prismaMock.run.findUnique(args) : { status: "RUNNING" };
  });
  prismaMock.run.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.runStep.create.mockResolvedValue({ id: "step-row" });
  prismaMock.runStep.update.mockResolvedValue({});
  prismaMock.runStep.findFirst.mockResolvedValue({ id: "step-row" });
  prismaMock.runStep.findMany.mockResolvedValue([]);
  prismaMock.activityLog.create.mockResolvedValue({});
  prismaMock.activityLog.findFirst.mockResolvedValue(null);
  prismaMock.toolCall.findMany.mockResolvedValue([]);
});
afterAll(() => vi.restoreAllMocks());

// Rule #10 (Codex P1): every run-step read/write and every run read the runner issues names the owning tenant.
// Checked after EVERY test in this file (crash, approval pause, interrupt, completion, manager row, stop reads).
const hasTenantScope = (where: unknown) => {
  const w = where as { run?: { pipeline?: { company?: { tenantId?: string } } }; pipeline?: { company?: { tenantId?: string } } } | undefined;
  return (w?.run?.pipeline?.company?.tenantId ?? w?.pipeline?.company?.tenantId) === "tenant-1";
};
afterEach(() => {
  const unscoped = [
    ...prismaMock.runStep.update.mock.calls.map((c) => ["runStep.update", (c[0] as { where: unknown }).where] as const),
    ...prismaMock.runStep.findFirst.mock.calls.map((c) => ["runStep.findFirst", (c[0] as { where: unknown }).where] as const),
    ...prismaMock.run.findFirst.mock.calls.map((c) => ["run.findFirst", (c[0] as { where: unknown }).where] as const),
  ].filter(([, where]) => !hasTenantScope(where)).map(([op]) => op);
  expect(unscoped, "a predicate without the tenant relation (rule #10)").toEqual([]);
});

describe("Durdur — only RUNNING can start a new delegation", () => {
  for (const status of ["PAUSED", "CANCELLED", "WAITING_APPROVAL", "FAILED", "COMPLETED", "PENDING"]) {
    it(`${status} before a delegation → refused, no worker loop, no step row, run NOT finalized`, async () => {
      prismaMock.run.findUnique.mockResolvedValue(runRow({ status }));
      const results = await delegations(2);
      expect(workerLoops()).toBe(0);
      expect(stepRows().some((n) => n.startsWith("delegate:"))).toBe(false);
      expect(results).toHaveLength(2);
      for (const r of results) expect(r).toMatchObject({ error: expect.stringContaining(status) });
      expect(terminalWrites()).toEqual([]); // neither FAILED nor COMPLETED: the operator's status stands
    });
  }

  it("a missing scoped run cannot start a delegation or be finalized", async () => {
    prismaMock.run.findFirst.mockResolvedValue(null);
    await delegations(1);
    expect(workerLoops()).toBe(0);
    expect(terminalWrites()).toEqual([]);
  });

  it("paused in the middle: the first delegation ran, the second is refused, no further step starts", async () => {
    let reads = 0;
    prismaMock.run.findUnique.mockImplementation(async () => {
      reads++;
      // reads 1-2 = first delegation (status + governance); from the third on the operator paused the run
      return runRow({ status: reads <= 2 ? "RUNNING" : "PAUSED" });
    });
    const results = await delegations(3);
    expect(workerLoops()).toBe(1);
    expect(stepRows().filter((n) => n.startsWith("delegate:"))).toHaveLength(1);
    expect(results[0]).toMatchObject({ agent: "Researcher" });
    expect(results[1]).toMatchObject({ error: expect.stringContaining("PAUSED") });
    expect(results[2]).toMatchObject({ error: expect.stringContaining("PAUSED") });
    expect(terminalWrites()).toEqual([]);
  });

  it("worker loop interrupted at a turn boundary → step back to PENDING, run not finalized", async () => {
    prismaMock.run.findUnique.mockResolvedValueOnce(runRow()).mockResolvedValueOnce(runRow()).mockResolvedValue(runRow({ status: "PAUSED" }));
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        const r = await getTool("delegate")!.handler({ agentId: "worker-1", task: "t" });
        expect(r).toMatchObject({ error: expect.stringContaining("interrupted") });
        return loopResult(0);
      }
      throw interrupt();
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    const pending = prismaMock.runStep.update.mock.calls.find((c) => (c[0] as { data: { status?: string } }).data.status === "PENDING");
    expect(pending).toBeTruthy();
    expect(terminalWrites()).toEqual([]);
  });

  it("manager loop interrupted at a turn boundary → clean exit: not FAILED, no failure activity row", async () => {
    runAgentLoopMock.mockRejectedValue(interrupt());
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(terminalWrites()).toEqual([]);
    const actions = prismaMock.activityLog.create.mock.calls.map((c) => (c[0] as { data: { action: string } }).data.action);
    expect(actions).not.toContain("run.hierarchical_failed");
  });

  it("a plain manager error is still a failure (regression guard for the interrupt carve-out)", async () => {
    runAgentLoopMock.mockRejectedValue(new Error("boom"));
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(terminalWrites()).toEqual(["FAILED"]);
  });
});

describe.each(["false", "true"])("BRA-111: late stop with JOB_STATE_DUAL_WRITE=%s", (dual) => {
  beforeEach(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", dual); });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["success", "manager error", "budget refusal"])(
    "a manual hard stop between the last check and the lifecycle write wins over %s",
    async (outcome) => {
      let checks = 0;
      prismaMock.run.findFirst.mockImplementation(async ({ select }) => {
        if (!select?.status) return { costUsd: 0 };
        const status = ++checks === 1 ? "RUNNING" : "FAILED";
        return { status, ...(select.state ? { state: status } : {}) };
      });
      if (outcome === "budget refusal") prismaMock.run.findUnique.mockResolvedValue(runRow({ jobBudget: { maxUsd: 0.1 } }));
      if (outcome === "manager error") runAgentLoopMock.mockRejectedValue(Object.assign(new Error("boom"), { costSoFarUsd: 0.25 }));
      else runAgentLoopMock.mockResolvedValue(loopResult(0.25));

      await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });

      expect(checks).toBeGreaterThanOrEqual(2);
      expect(terminalWrites()).toEqual([]);
      expect(prismaMock.run.updateMany).toHaveBeenCalledWith({
        where: { id: "run-1", pipeline: { company: { tenantId: "tenant-1" } }, OR: [{ costUsd: null }, { costUsd: { lt: 0.25 } }] },
        data: { costUsd: 0.25 },
      });
      expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: expect.stringMatching(/^run\.hierarchical_/) }) }),
      );
    },
  );
});

describe("review fixes: never finalize over an external stop; approval waits are not failures", () => {
  it.each(["PAUSED", "FAILED"])("%s after the last delegation: manager finishes without a terminal write", async (status) => {
    let managerDone = false;
    prismaMock.run.findUnique.mockImplementation(async () => runRow({ status: managerDone ? status : "RUNNING" }));
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await getTool("delegate")!.handler({ agentId: "worker-1", task: "only one" });
        managerDone = true;
        return loopResult(0);
      }
      return loopResult(0.1);
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(workerLoops()).toBe(1);
    expect(terminalWrites()).toEqual([]);
  });

  it("manager throws a plain error while the run is CANCELLED → not overwritten with FAILED", async () => {
    prismaMock.run.findUnique.mockResolvedValue(runRow({ status: "CANCELLED" }));
    runAgentLoopMock.mockRejectedValue(new Error("boom"));
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(terminalWrites()).toEqual([]);
  });

  it.each([true, false])("a delegation that ends at an approval keeps what it says of a local model (SPEND_CAP_LOCAL_FALLBACK %s)", async on => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("SPEND_CAP_LOCAL_FALLBACK", String(on));
    prismaMock.activityLog.findMany.mockResolvedValue([{ action: "run.provider_failover", details: { cause: "spend_limit", limit: "company", to: "OLLAMA", model: "m" } }]);
    try {
      runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
        if (cfg.toolNames.includes("delegate")) { await getTool("delegate")!.handler({ agentId: "worker-1", task: "spend" }); return loopResult(0); }
        return { ...loopResult(0.2), totalToolCalls: 1, turns: [{ content: "", toolCalls: [{ id: "t", name: "x", input: {}, output: null, durationMs: 1,
          error: "Action paused — waiting for spend approval (approval id appr-1)" }] }] };
      });
      await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
      const held = prismaMock.runStep.update.mock.calls.map(c => c[0] as { where: { id: string }; data: { status?: string; reasoning?: string } })
        .filter(c => c.where.id !== "mgr-step-1" && c.data.status === "PENDING");
      expect(held.map(c => c.data.reasoning)).toEqual(["Paused: a tool call is waiting for approval — delegation not completed."
        + (on ? " The company spend limit did not cover the next call, so this step went on with the local model m (OLLAMA)." : "")]);
      if (on) expect(prismaMock.activityLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ tenantId: "tenant-1", resourceId: "run-1" }) }));
    } finally { vi.unstubAllEnvs(); }
  });

  it("worker hits an approval gate: step goes back to PENDING (not FAILED), manager is told, no later delegation, run left alone", async () => {
    let status = "RUNNING";
    prismaMock.run.findUnique.mockImplementation(async () => runRow({ status }));
    const results: unknown[] = [];
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        results.push(await getTool("delegate")!.handler({ agentId: "worker-1", task: "spend" }));
        results.push(await getTool("delegate")!.handler({ agentId: "worker-1", task: "spend more" }));
        return loopResult(0);
      }
      status = "WAITING_APPROVAL"; // executeTool parked the run
      return {
        ...loopResult(0.2),
        turns: [{ content: "", toolCalls: [{ id: "t", name: "x", input: {}, output: null, durationMs: 1, error: "Action paused — waiting for spend approval (approval id appr-1)" }] }],
        totalToolCalls: 1,
      };
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    // worker rows only: the manager:dispatch row ("mgr-step-1") is closed COMPLETED by the runner itself
    const statuses = prismaMock.runStep.update.mock.calls
      .filter((c) => (c[0] as { where: { id: string } }).where.id !== "mgr-step-1")
      .map((c) => (c[0] as { data: { status?: string } }).data.status);
    expect(statuses).toContain("PENDING");
    expect(statuses).not.toContain("FAILED");
    expect(statuses).not.toContain("COMPLETED");
    expect(results[0]).toMatchObject({ error: expect.stringContaining("waiting for approval") });
    expect(results[1]).toMatchObject({ error: expect.stringContaining("WAITING_APPROVAL") });
    expect(workerLoops()).toBe(1);
    expect(terminalWrites()).toEqual([]);
  });

  it("worker crashes with a plain error: its step is marked FAILED (not left RUNNING) and the error propagates", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await expect(getTool("delegate")!.handler({ agentId: "worker-1", task: "t" })).rejects.toThrow("worker boom");
        return loopResult(0);
      }
      throw new Error("worker boom");
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    const failed = prismaMock.runStep.update.mock.calls.find((c) => (c[0] as { data: { status?: string } }).data.status === "FAILED");
    expect(failed).toBeTruthy();
  });

  const managerRowUpdate = () =>
    prismaMock.runStep.update.mock.calls.find((c) => (c[0] as { where: { id: string } }).where.id === "mgr-step-1")?.[0] as
      | { data: { status?: string; error?: string | null; transcript?: unknown; completedAt?: unknown } }
      | undefined;

  it("manager:dispatch row is closed COMPLETED with its transcript dropped after a normal run", async () => {
    await delegations(1);
    const row = managerRowUpdate();
    expect(row?.data.status).toBe("COMPLETED");
    expect(Object.keys(row!.data)).toContain("transcript");
    expect(row?.data.completedAt).toBeInstanceOf(Date);
  });

  it("manager:dispatch row is closed FAILED (with the error) when the manager throws, PENDING on a turn-boundary interrupt", async () => {
    runAgentLoopMock.mockRejectedValue(new Error("boom"));
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(managerRowUpdate()?.data).toMatchObject({ status: "FAILED", error: "boom" });

    prismaMock.runStep.update.mockClear();
    runAgentLoopMock.mockReset().mockRejectedValue(interrupt());
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    const row = managerRowUpdate();
    expect(row?.data.status).toBe("PENDING");
    expect(row?.data.completedAt).toBeUndefined();
    expect(Object.keys(row!.data)).not.toContain("transcript"); // PENDING keeps its checkpoint (sequential interrupt path does too)
  });

  it("manager finished but a delegation parked the run (approval wait) → manager row PENDING, not COMPLETED, checkpoint kept", async () => {
    prismaMock.run.findUnique.mockResolvedValue(runRow({ status: "WAITING_APPROVAL" }));
    await delegations(1);
    const row = managerRowUpdate();
    expect(row?.data.status).toBe("PENDING");
    expect(Object.keys(row!.data)).not.toContain("transcript");
  });

  it("strict status read before a delegation: a failing read refuses the call (fail-closed), no worker starts", async () => {
    prismaMock.run.findUnique.mockRejectedValueOnce(new Error("db down")); // only the strict pre-delegation read fails
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await expect(getTool("delegate")!.handler({ agentId: "worker-1", task: "t" })).rejects.toThrow("db down");
      }
      return loopResult(0);
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(workerLoops()).toBe(0);
    expect(stepRows().some((n) => n.startsWith("delegate:"))).toBe(false);
  });

  it("a failing external-stop status read never masks the manager's real error (run still FAILED)", async () => {
    // The external-stop read is the FIRST status-only findFirst after the manager throws; the lifecycle writer's
    // own read (same shape) comes after it and must still work, so only that first read fails.
    let stopReadFailed = false;
    prismaMock.run.findFirst.mockImplementation(async (args: { select?: Record<string, unknown> }) => {
      const keys = Object.keys(args?.select ?? {});
      if (keys.length === 1 && keys[0] === "status" && !stopReadFailed) {
        stopReadFailed = true;
        throw new Error("db down");
      }
      return { status: "RUNNING" };
    });
    runAgentLoopMock.mockRejectedValue(new Error("boom"));
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(terminalWrites()).toEqual(["FAILED"]);
    expect(prismaMock.run.updateMany.mock.calls.map((c) => (c[0] as { data: { error?: string } }).data.error)).toContain("boom");
  });

  it("a COMPLETED worker step drops its crash-carrier transcript, like a sequential step", async () => {
    await delegations(1);
    const done = prismaMock.runStep.update.mock.calls.find(
      (c) => (c[0] as { where: { id: string } }).where.id !== "mgr-step-1" && (c[0] as { data: { status?: string } }).data.status === "COMPLETED",
    );
    expect(done).toBeTruthy();
    expect(Object.keys((done![0] as { data: object }).data)).toContain("transcript");
  });

  it("interrupt while the run still reads RUNNING (open handoff) → treated as PAUSED, never 'Run is RUNNING'", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        const r = await getTool("delegate")!.handler({ agentId: "worker-1", task: "t" });
        const r2 = await getTool("delegate")!.handler({ agentId: "worker-1", task: "t2" });
        expect(r).toMatchObject({ error: expect.stringContaining("PAUSED") });
        expect(r2).toMatchObject({ error: expect.stringContaining("PAUSED") });
        return loopResult(0);
      }
      throw interrupt();
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(terminalWrites()).toEqual([]);
  });
});

describe("risk stops run before every delegation (not only the job budget)", () => {
  it("hard stop flag on the run → delegation refused, run FAILED", async () => {
    prismaMock.activityLog.findFirst.mockResolvedValue({ id: "al-1" });
    const results = await delegations(1);
    expect(workerLoops()).toBe(0);
    expect(results[0]).toMatchObject({ error: expect.stringMatching(/manually stopped by governance policy/) });
    expect(terminalWrites()).toEqual(["FAILED"]);
  });

  it("cost anomaly: after the first delegation spent 0.5 of a 1.0 budget (>20%) the next one is refused, run FAILED", async () => {
    prismaMock.run.findUnique.mockResolvedValue(runRow({ budgetUsd: 1 }));
    const results = await delegations(2);
    // first delegation: cost 0 → allowed (worker costs 0.5); second: 0.5 > 0.2 → refused
    expect(workerLoops()).toBe(1);
    expect(results[1]).toMatchObject({ error: expect.stringMatching(/exceeds 20% of budget/) });
    expect(terminalWrites()).toEqual(["FAILED"]);
  });

  it("loop stop: five consecutive FAILED steps → refused, run FAILED", async () => {
    const failed = Array.from({ length: 5 }, (_, i) => ({ status: "FAILED", stepIndex: 5 - i }));
    prismaMock.run.findUnique.mockResolvedValue(runRow({ steps: failed }));
    const results = await delegations(1);
    expect(workerLoops()).toBe(0);
    expect(results[0]).toMatchObject({ error: expect.stringMatching(/consecutive step failures/) });
    expect(terminalWrites()).toEqual(["FAILED"]);
  });

  it("spam stop: three outreach calls to one target recorded on the run's steps → refused", async () => {
    prismaMock.toolCall.findMany.mockImplementation(async (args: { where: { toolName?: unknown } }) =>
      JSON.stringify(args.where).includes("send_email") ? [1, 2, 3].map(() => ({ input: { to: "a@example.invalid" } })) : []);
    const results = await delegations(1);
    expect(workerLoops()).toBe(0);
    expect(results[0]).toMatchObject({ error: expect.stringMatching(/unanswered outreach messages/) });
    expect(terminalWrites()).toEqual(["FAILED"]);
  });

  it("brand stop: a flagged draft recorded on the run → refused", async () => {
    prismaMock.toolCall.findMany.mockImplementation(async (args: { where: { toolName?: unknown } }) =>
      JSON.stringify(args.where).includes("generate_post") ? [{ output: { text: "guaranteed returns, risk-free profit" } }] : []);
    const results = await delegations(1);
    expect(workerLoops()).toBe(0);
    expect(results[0]).toMatchObject({ error: expect.stringMatching(/brand safety/) });
    expect(terminalWrites()).toEqual(["FAILED"]);
  });

  it("hard USD ceiling (job budget maxUsd): once spent past it no further delegation starts and the run is FAILED", async () => {
    prismaMock.run.findUnique.mockResolvedValue(runRow({ jobBudget: { maxUsd: 0.5 } }));
    const results = await delegations(3);
    expect(workerLoops()).toBe(1); // worker 1 spends 0.5 ≥ maxUsd → 2 and 3 refused
    expect(results[1]).toMatchObject({ error: expect.stringMatching(/Delegation refused/) });
    expect(results[2]).toMatchObject({ error: expect.stringMatching(/Delegation refused/) });
    expect(terminalWrites()).toEqual(["FAILED"]);
  });

  it("clean run: nothing refused, COMPLETED", async () => {
    const results = await delegations(2);
    expect(workerLoops()).toBe(2);
    expect(results.every((r) => (r as { agent?: string }).agent === "Researcher")).toBe(true);
    expect(terminalWrites()).toEqual(["COMPLETED"]);
  });
});

describe("loops are governed (govContext)", () => {
  it("manager loop gets govContext bound to the manager:dispatch row; worker loop to its own delegation row", async () => {
    prismaMock.runStep.create.mockImplementation(async (a: { data: { name: string } }) => ({ id: `row-${a.data.name}` }));
    await delegations(1);
    const mgr = runAgentLoopMock.mock.calls.find((c) => (c[0] as { toolNames: string[] }).toolNames.includes("delegate"))![0] as { govContext: Record<string, unknown> };
    expect(mgr.govContext).toEqual({ tenantId: "tenant-1", companyId: "co-1", runId: "run-1", runStepId: "mgr-step-1", autonomy: "BALANCED", hierarchical: "manager", approvalStop: { status: null }, claimStartedAt: expect.any(Date), onCheckpoint: expect.any(Function), onPaid: expect.any(Function), onUsage: expect.any(Function) });
    const wrk = runAgentLoopMock.mock.calls.find((c) => !(c[0] as { toolNames: string[] }).toolNames.includes("delegate"))![0] as { govContext: Record<string, unknown> };
    expect(wrk.govContext).toEqual({ tenantId: "tenant-1", companyId: "co-1", runId: "run-1", runStepId: "row-delegate:Researcher", autonomy: "SUPERVISED", hierarchical: "worker", claimStartedAt: expect.any(Date), approvalStop: { status: null }, onPaid: expect.any(Function), onUsage: expect.any(Function) });
  });

  it("no dispatch row id → manager loop refused (fail-closed), run FAILED, nothing ran ungoverned", async () => {
    dispatchMock.mockResolvedValue(undefined);
    runAgentLoopMock.mockResolvedValue(loopResult(0));
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(managerLoops()).toBe(0);
    expect(terminalWrites()).toEqual(["FAILED"]);
  });
});

describe("tenant scope: the row-id fallback read", () => {
  it("a create that returns no id falls back to a tenant-scoped findFirst (checked by the afterEach)", async () => {
    prismaMock.runStep.create.mockResolvedValue({});
    await delegations(1);
    expect(prismaMock.runStep.findFirst).toHaveBeenCalled();
  });
});

describe("BRA-210 — a crashed loop's PAID turns are recorded (the error carries costSoFarUsd)", () => {
  const paidCrash = (usd: number, msg = "DEEPSEEK API error 503: upstream unavailable") =>
    Object.assign(new Error(msg), { costSoFarUsd: usd });
  const rowWrites = () =>
    prismaMock.runStep.update.mock.calls.map((c) => (c[0] as { where: { id: string }; data: { status?: string; costUsd?: number } }));
  const finalCost = () => {
    const w = prismaMock.run.updateMany.mock.calls.map((c) => c[0] as { data: { status?: string; costUsd?: number } }).filter((c) => c.data.costUsd !== undefined);
    return w.at(-1)?.data.costUsd; // written right before the final status, in the same transaction
  };

  it.each([Object.freeze(new Error("frozen")), "non-error throw"])(
    "BRA-210: the manager and worker retain their own paid turns when a failure cannot carry them (%s)",
    async (failure) => {
      runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[]; govContext: { onPaid?: (delta: number) => void; onUsage: (input: number, output: number) => void } }) => {
        if (cfg.toolNames.includes("delegate")) {
          cfg.govContext.onPaid?.(0.2);
          cfg.govContext.onUsage(71, 4);
          await getTool("delegate")!.handler({ agentId: "worker-1", task: "a" });
          return loopResult(0);
        }
        cfg.govContext.onPaid?.(0.1);
        cfg.govContext.onUsage(32, 3);
        cfg.govContext.onPaid?.(0.3);
        cfg.govContext.onUsage(97, 2);
        throw failure;
      });
      await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
      const failed = rowWrites().find((w) => w.data.status === "FAILED" && w.where.id !== "mgr-step-1");
      expect(failed?.data.costUsd).toBeCloseTo(0.4, 9);
      expect(failed?.data).toMatchObject({ promptTokens: 129, completionTokens: 5 });
      expect(rowWrites().find((w) => w.where.id === "mgr-step-1")?.data).toMatchObject({ promptTokens: 71, completionTokens: 4 });
      expect(finalCost()).toBeCloseTo(0.6, 9);
    },
  );

  it("BRA-209: a result-only loop keeps its real totals, a paid error without usage stays unknown", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await getTool("delegate")!.handler({ agentId: "worker-1", task: "a" });
        throw paidCrash(0.2);
      }
      return { ...loopResult(0.1), totalInputTokens: 33, totalOutputTokens: 6 };
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(rowWrites().find((w) => w.data.status === "COMPLETED")?.data).toMatchObject({ promptTokens: 33, completionTokens: 6 });
    expect(rowWrites().find((w) => w.data.status === "FAILED")?.data).toMatchObject({ promptTokens: null, completionTokens: null });
  });

  it("BRA-210: a frozen worker error carrying a cost cannot be charged again to the manager", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await getTool("delegate")!.handler({ agentId: "worker-1", task: "a" });
        return loopResult(0);
      }
      throw Object.freeze(paidCrash(0.3));
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(finalCost()).toBeCloseTo(0.3, 9);
  });

  it("worker 5xx after paid turns: its row is FAILED with the paid cost, and the run counter (budget gate) sees it", async () => {
    prismaMock.run.findUnique.mockResolvedValue(runRow({ jobBudget: { maxUsd: 0.5 } }));
    const outcomes: unknown[] = [];
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        const delegate = getTool("delegate")!;
        outcomes.push(await delegate.handler({ agentId: "worker-1", task: "a" }).then(() => "ok", () => "crashed"));
        outcomes.push(await delegate.handler({ agentId: "worker-1", task: "b" })); // budget gate: 0.6 ≥ 0.5 → refused
        return loopResult(0);
      }
      throw paidCrash(0.6);
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(outcomes[0]).toBe("crashed");
    expect(outcomes[1]).toMatchObject({ error: expect.stringMatching(/Delegation refused/) });
    expect(workerLoops()).toBe(1); // the second delegation never started: the paid crash counted against the job budget
    const failed = rowWrites().find((w) => w.data.status === "FAILED" && w.where.id !== "mgr-step-1");
    expect(failed?.data.costUsd).toBeCloseTo(0.6, 9);
  });

  it("DEFENSIVE (executeTool normally turns a handler throw into a string result, so this path is not reachable today): the same error rethrown through the manager loop is counted ONCE, not twice", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await getTool("delegate")!.handler({ agentId: "worker-1", task: "a" }); // rejects with the worker's error object
        return loopResult(0);
      }
      throw paidCrash(0.3);
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(terminalWrites()).toEqual(["FAILED"]);
    expect(finalCost()).toBeCloseTo(0.3, 9); // 0.3, not 0.6
  });

  it("the manager's own crash carries its paid turns into the FAILED write (plus any delegation cost)", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await getTool("delegate")!.handler({ agentId: "worker-1", task: "a" }); // worker spends 0.5 and completes
        throw paidCrash(0.2, "manager 503");
      }
      return loopResult(0.5);
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    expect(finalCost()).toBeCloseTo(0.7, 9);
  });

  it("an error WITHOUT a cost (non-Error throw, frozen error, legacy) records 0 and still FAILs the row", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        await getTool("delegate")!.handler({ agentId: "worker-1", task: "a" }).catch(() => {});
        return loopResult(0);
      }
      throw Object.freeze(new Error("frozen boom"));
    });
    await processHierarchicalRun({ runId: "run-1", tenantId: "tenant-1", pipeline, input: "go" });
    const failed = rowWrites().find((w) => w.data.status === "FAILED" && w.where.id !== "mgr-step-1");
    expect(failed?.data.costUsd).toBe(0);
  });
});
