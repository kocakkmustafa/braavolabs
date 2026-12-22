/**
 * ONY-05 b / AJS-09 b — a hierarchical run under an engaged global Stop (GOVERNANCE_SCOPE_STOP) and under the milestone
 * gate (MILESTONE_EVIDENCE_GATE). Real runner and real governance engine; persistence and the agent loop are synthetic:
 * the fake loop calls `assertResumeClaim` where the real loop does (before a model turn and before a tool call).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loop = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", () => ({ runAgentLoop: (...a: unknown[]) => loop(...a) }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: push }));

type LogRow = { id: string; tenantId: string; action: string; resource: string; resourceId: string; actor: string; details: any; createdAt: Date };
const db = vi.hoisted(() => ({ status: "RUNNING", steps: [] as unknown, log: [] as LogRow[], failLedger: false }));
const prismaMock = vi.hoisted(() => ({
  agent: { findUnique: vi.fn(), findMany: vi.fn() },
  run: { findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  runStep: { create: vi.fn(), update: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  activityLog: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  toolCall: { findMany: vi.fn() },
}));
vi.mock("../../../lib/db", () => ({ prisma: prismaMock, tenantTx: (fn: (tx: unknown) => unknown) => fn(prismaMock) }));
vi.mock("../hierarchical", () => ({
  buildManagerContext: () => "team",
  loadWorkers: async () => [],
  recordManagerDispatch: async () => ({ kind: "start", id: "mgr-step", startedAt: new Date() }),
  resolveWorker: async () => ({ id: "w1", name: "Writer", systemPrompt: "w", tools: [], model: "m", companyId: "c1", autonomy: "BALANCED" }),
  trackDelegation: () => {},
  clearDelegationCounter: () => {},
}));

import { processHierarchicalRun } from "../hierarchical-runner";
import { getTool } from "../../agent/registry";

const done = { finalContent: "done", turns: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0, totalToolCalls: 0 };
type LoopCfg = { toolNames: string[]; govContext: { assertResumeClaim?: () => Promise<void> } };
const isManager = (c: LoopCfg) => c.toolNames.includes("delegate");
const engage = () => db.log.push({ id: "latch-1", tenantId: "t1", action: "governance.global_stop", resource: "company", resourceId: "c1", actor: "u1", details: {}, createdAt: new Date() });
const refusals = () => db.log.filter((r) => r.action === "governance.scope_stop");
const finals = () => prismaMock.run.updateMany.mock.calls.map((c) => c[0].data).filter((d) => d.status);
const start = (steps: unknown = []) => processHierarchicalRun({
  runId: "r1", tenantId: "t1", jobId: "j1", input: "go",
  pipeline: { id: "p1", companyId: "c1", managerAgentId: "m1", maxDelegationDepth: 3, steps } as never,
});

beforeEach(() => {
  vi.clearAllMocks();
  loop.mockReset().mockResolvedValue(done);
  push.mockResolvedValue(undefined);
  Object.assign(db, { status: "RUNNING", steps: [], log: [], failLedger: false });
  process.env.GOVERNANCE_SCOPE_STOP = "true";
  prismaMock.agent.findUnique.mockResolvedValue({ id: "m1", companyId: "c1", name: "Mgr", systemPrompt: "m", tools: [], model: "m", autonomy: "BALANCED" });
  prismaMock.agent.findMany.mockResolvedValue([{ id: "m1", name: "Mgr", role: "manager" }]);
  prismaMock.run.findFirst.mockImplementation(async () => ({
    id: "r1", status: db.status, budgetUsd: null, jobBudget: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps: [],
    pipeline: { companyId: "c1", pipelineType: "HIERARCHICAL", managerAgentId: "m1", steps: db.steps, company: { id: "c1", tenantId: "t1" } },
  }));
  prismaMock.run.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.runStep.create.mockResolvedValue({ id: "s1" });
  prismaMock.runStep.update.mockResolvedValue({});
  prismaMock.runStep.findFirst.mockResolvedValue({ id: "s1" });
  prismaMock.runStep.findMany.mockResolvedValue([]);
  prismaMock.toolCall.findMany.mockResolvedValue([]);
  prismaMock.activityLog.findFirst.mockResolvedValue(null);
  prismaMock.activityLog.create.mockImplementation(async ({ data }: any) => { db.log.push({ id: `l${db.log.length}`, createdAt: new Date(), ...data }); return data; });
  prismaMock.activityLog.findMany.mockImplementation(async ({ where }: any) => {
    if (db.failLedger && where.OR) throw new Error("db down");
    const actions = where.action.in ?? [where.action];
    return db.log.filter((r) => r.tenantId === where.tenantId && actions.includes(r.action) && (!where.resourceId || r.resourceId === where.resourceId)
      && (!where.OR || where.OR.some((k: any) => k.resource === r.resource && k.resourceId === r.resourceId)));
  });
});
afterEach(() => { delete process.env.GOVERNANCE_SCOPE_STOP; delete process.env.MILESTONE_EVIDENCE_GATE; });

describe("ONY-05 b: global Stop on hierarchical turns", () => {
  it("engaged before the start: no manager turn, run FAILED with the reason, one audit row and one push", async () => {
    engage();
    await start();
    expect(loop).not.toHaveBeenCalled();
    expect(finals()).toEqual([expect.objectContaining({ status: "FAILED", error: expect.stringContaining("Global stop is engaged") })]);
    expect(refusals()).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("a second delivery under the same latch is refused and audited again, without a second push", async () => {
    engage();
    await start();
    await start();
    expect(refusals()).toHaveLength(2);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("engaged between manager turns: the next turn does not run, although no delegation happened", async () => {
    const turns: string[] = [];
    loop.mockImplementation(async (c: LoopCfg) => {
      await c.govContext.assertResumeClaim!();
      turns.push("one");
      engage();
      await c.govContext.assertResumeClaim!();
      turns.push("two");
      return done;
    });
    await start();
    expect(turns).toEqual(["one"]);
    expect(finals()).toEqual([expect.objectContaining({ status: "FAILED" })]);
  });

  it("engaged inside a worker loop: the worker's next call is refused, no further work, still one push", async () => {
    let workerCalls = 0;
    loop.mockImplementation(async (c: LoopCfg) => {
      if (!isManager(c)) {
        engage();
        await c.govContext.assertResumeClaim!();
        workerCalls++;
        return done;
      }
      await getTool("delegate")!.handler({ agentId: "w1", task: "t" }).catch(() => {});
      await c.govContext.assertResumeClaim!();
      return done;
    });
    await start();
    expect(workerCalls).toBe(0);
    expect(finals()).toEqual([expect.objectContaining({ status: "FAILED" })]);
    expect(refusals()).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("parallel calls meeting the latch together report it once", async () => {
    loop.mockImplementation(async (c: LoopCfg) => {
      engage();
      const r = await Promise.allSettled([1, 2, 3].map(() => c.govContext.assertResumeClaim!()));
      expect(r.every((x) => x.status === "rejected")).toBe(true);
      throw (r[0] as PromiseRejectedResult).reason;
    });
    await start();
    expect(refusals()).toHaveLength(1);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("a run the fan-out already cancelled is left to the turn boundary: no refusal, no push", async () => {
    loop.mockImplementation(async (c: LoopCfg) => {
      engage();
      db.status = "CANCELLED";
      await c.govContext.assertResumeClaim!();
      throw Object.assign(new Error("interrupted"), { name: "HandoffInterrupt" });
    });
    await start();
    expect(refusals()).toEqual([]);
    expect(push).not.toHaveBeenCalled();
    expect(finals()).toEqual([]);
  });

  it("cancelled right after the refusal: parked as a fresh start, never a saved failure to replay", async () => {
    loop.mockImplementation(async (c: LoopCfg) => {
      engage();
      await c.govContext.assertResumeClaim!().catch((e) => { db.status = "CANCELLED"; throw e; });
      return done;
    });
    await start();
    expect(finals()).toEqual([]);
    const parked = prismaMock.runStep.update.mock.calls.at(-1)![0].data;
    expect(parked).toMatchObject({ status: "PENDING", transcript: { beforeLocalStart: true } });
  });

  it("an unreadable ledger refuses the run", async () => {
    db.failLedger = true;
    await start();
    expect(loop).not.toHaveBeenCalled();
    expect(finals()).toEqual([expect.objectContaining({ status: "FAILED", error: "Stop state could not be read" })]);
  });

  it("flag OFF: an engaged latch is not read and the run completes", async () => {
    delete process.env.GOVERNANCE_SCOPE_STOP;
    engage();
    loop.mockImplementation(async (c: LoopCfg) => { await c.govContext.assertResumeClaim!(); return done; });
    await start();
    expect(prismaMock.activityLog.findMany).not.toHaveBeenCalled();
    expect(finals()).toEqual([expect.objectContaining({ status: "COMPLETED" })]);
  });
});

describe("AJS-09 b: milestones in hierarchical runs", () => {
  const milestone = [{ name: "design", agentRole: "pm", order: 0, config: { milestone: true } }];
  beforeEach(() => { delete process.env.GOVERNANCE_SCOPE_STOP; process.env.MILESTONE_EVIDENCE_GATE = "true"; });

  it("a plan with a milestone is refused before the manager starts; without one it runs", async () => {
    await start(milestone);
    expect(loop).not.toHaveBeenCalled();
    expect(finals()).toEqual([expect.objectContaining({ status: "FAILED", error: expect.stringContaining("hierarchical") })]);
    prismaMock.run.updateMany.mockClear();
    await start([]);
    expect(finals()).toEqual([expect.objectContaining({ status: "COMPLETED" })]);
  });

  it("a run pinned as sequential and switched to hierarchical (milestone stripped) is refused", async () => {
    db.log.push({ id: "pin", tenantId: "t1", action: "run.milestone_plan_pinned", resource: "run", resourceId: "r1", actor: "system", details: { planSha256: "a".repeat(64) }, createdAt: new Date() });
    await start([]);
    expect(loop).not.toHaveBeenCalled();
    expect(finals()).toEqual([expect.objectContaining({ status: "FAILED" })]);
  });

  it("a milestone added while the manager runs stops the next delegation and fails the run", async () => {
    let answer: unknown;
    loop.mockImplementation(async (c: LoopCfg) => {
      if (!isManager(c)) throw new Error("worker must not start");
      db.steps = milestone;
      answer = await getTool("delegate")!.handler({ agentId: "w1", task: "t" });
      return done;
    });
    await start([]);
    expect(answer).toEqual({ error: expect.stringContaining("Delegation refused: Milestone evidence") });
    expect(prismaMock.runStep.create).not.toHaveBeenCalled();
    expect(finals()).toEqual([expect.objectContaining({ status: "FAILED" })]);
  });

  it("flag OFF: a milestone changes nothing", async () => {
    delete process.env.MILESTONE_EVIDENCE_GATE;
    await start(milestone);
    expect(finals()).toEqual([expect.objectContaining({ status: "COMPLETED" })]);
  });
});
