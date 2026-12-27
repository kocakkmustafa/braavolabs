/**
 * D-011 regression guard (E2/T4): delegated worker loops must run with the
 * parent run's tenant context. Before the fix, hierarchical-runner spawned
 * workers with `tenantId: undefined`, silently routing a BYOK tenant's data
 * to the SYSTEM Anthropic key on every delegated step — a live violation of
 * the BYOK privacy contract (plan §2.2 / findings D-011).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const runAgentLoopMock = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", () => ({
  runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a),
}));

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const prismaMock = vi.hoisted(() => ({
  agent: { findUnique: vi.fn() },
  run: { update: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  runStep: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  approval: { findFirst: async () => null, findMany: async () => [] }, $queryRaw: async () => [], // no open approval
  activityLog: { create: vi.fn(), findFirst: vi.fn().mockResolvedValue(null) },
  toolCall: { findMany: vi.fn().mockResolvedValue([]) },
}));
// BRA-212: the governance engine reads the run via a tenant-scoped findFirst (include.steps); route it to the findUnique fake these tests already drive.
vi.mock("../../../lib/db", () => ({ tenantTx: (fn: (tx: unknown) => unknown) => fn(prismaMock), prisma: { ...prismaMock, run: { ...prismaMock.run, findFirst: (a: any) => (a?.include?.steps ? prismaMock.run.findUnique(a) : prismaMock.run.findFirst(a)) } } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

vi.mock("../hierarchical", () => ({
  buildManagerContext: () => "team context",
  loadWorkers: async () => [],
  recordManagerDispatch: async () => ({ kind: "start", id: "mgr-step-1", startedAt: new Date() }),
  resolveWorker: async () => ({
    id: "worker-1",
    name: "Researcher",
    systemPrompt: "You are a worker.",
    tools: ["web_search"],
    model: "llama-3.3-70b-versatile",
    companyId: "co-1",
  }),
  trackDelegation: () => {},
  clearDelegationCounter: () => {},
}));

import { processHierarchicalRun } from "../hierarchical-runner";
import { getTool } from "../../agent/registry";

const emptyLoopResult = {
  finalContent: "done",
  turns: [],
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCostUsd: 0.01,
  totalToolCalls: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.agent.findUnique.mockResolvedValue({
    id: "mgr-1",
    companyId: "co-1",
    systemPrompt: "You are the manager.",
    tools: [],
    model: "claude-sonnet-4-20250514",
  });
  prismaMock.run.update.mockResolvedValue({});
  prismaMock.run.findFirst.mockResolvedValue({ status: "RUNNING" });
  prismaMock.run.updateMany.mockResolvedValue({ count: 1 });
  // BRA-P0-08: delegate/finish read the run for the job-budget check; no budget = inert.
  prismaMock.run.findUnique.mockResolvedValue({
    id: "run-1", jobBudget: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps: [],
    pipeline: { company: { id: "co-1", tenantId: "tenant-1" } },
  });
  prismaMock.runStep.create.mockResolvedValue({});
  prismaMock.runStep.findMany.mockResolvedValue([]);
  prismaMock.runStep.update.mockResolvedValue({});
  prismaMock.runStep.findFirst.mockResolvedValue({ id: "rs-worker" });
  prismaMock.activityLog.create.mockResolvedValue({});
});

describe("hierarchical runner — worker tenant propagation (D-011)", () => {
  it("spawns delegated worker loops with the parent run's tenantId", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { toolNames: string[] }) => {
      if (cfg.toolNames.includes("delegate")) {
        // Manager turn — invoke the delegate tool exactly like the model would.
        const delegate = getTool("delegate");
        expect(delegate).toBeDefined();
        await delegate!.handler({ agentId: "worker-1", task: "research the EU market" });
      }
      return emptyLoopResult;
    });

    await processHierarchicalRun({
      runId: "run-1",
      tenantId: "tenant-1",
      pipeline: {
        id: "p-1",
        companyId: "co-1",
        managerAgentId: "mgr-1",
        maxDelegationDepth: 2,
      } as never,
      input: "kick off",
    });

    // Two loops ran: manager + delegated worker
    expect(runAgentLoopMock).toHaveBeenCalledTimes(2);

    const managerCall = runAgentLoopMock.mock.calls[0][0] as Record<string, unknown>;
    expect(managerCall.tenantId).toBe("tenant-1");

    // THE fix: the worker call carries the parent tenant context —
    // previously `tenantId: undefined` (system-Anthropic leak, D-011).
    const workerCall = runAgentLoopMock.mock.calls[1][0] as Record<string, unknown>;
    expect(workerCall.tenantId).toBe("tenant-1");
    expect(workerCall.systemPrompt).toBe("You are a worker.");
    expect(workerCall.model).toBe("llama-3.3-70b-versatile");

    // BRA-212: the governance engine (per-delegation check + final job-budget check) reads the run bound to the
    // run's tenant. The db mock routes the engine's include-read to run.findUnique; every such read must carry it.
    const engineReads = prismaMock.run.findUnique.mock.calls.map((c) => (c[0] as { where: { id: string; pipeline?: { company?: { tenantId?: string } } }; include?: unknown }));
    expect(engineReads.length).toBeGreaterThanOrEqual(2); // delegation check + final check
    for (const r of engineReads) expect(r.where).toEqual({ id: "run-1", pipeline: { company: { tenantId: "tenant-1" } } });

    // Run completes normally with the worker cost folded in
    expect(prismaMock.run.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({ status: "COMPLETED" }),
      }),
    );
  });
});
