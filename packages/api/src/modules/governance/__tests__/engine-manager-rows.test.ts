/**
 * BRA-111 / BRA-111b — the hierarchical runner's `manager:dispatch` bookkeeping row must not count as a "step" for the
 * governance engine: a FAILED manager row would feed the loop stop's consecutive-failure chain, and a COMPLETED one
 * would inflate the job budget's step counter.
 *
 * BRA-111b: the row is recognised STRUCTURALLY (HIERARCHICAL pipeline + stepIndex 0 + agentId = pipeline.managerAgentId),
 * not by name at the query. In a SEQUENTIAL run the step name is user text, so a step called `manager:dispatch` is an
 * ordinary step: it counts in the loop stop and in the step/token limits, even when written straight to the database.
 * Persistence is synthetic: `prisma.run.findUnique` returns the rows exactly as the DB would (no name filter applied).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const runFindUnique = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findFirst: (...a: unknown[]) => runFindUnique(...a) },
    activityLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

import { MANAGER_DISPATCH_STEP_NAME, runGovernanceChecks, runJobBudgetCheck } from "../engine";

type Step = {
  status: string;
  name: string;
  stepIndex: number;
  agentId: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
};

const SEQ = { pipelineType: "SEQUENTIAL", managerAgentId: null };
const HIER = { pipelineType: "HIERARCHICAL", managerAgentId: "mgr-1" };

const row = (steps: Step[], pipeline: { pipelineType: string; managerAgentId: string | null }, over: Record<string, unknown> = {}) => ({
  id: "run-1", jobBudget: null, budgetUsd: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null,
  // The DB returns steps ordered by stepIndex desc (the engine's query still asks for that).
  steps: [...steps].sort((a, b) => b.stepIndex - a.stepIndex),
  pipeline: { ...pipeline, company: { id: "co-1", tenantId: "tenant-1" } }, ...over,
});

const managerRow = (status: string, over: Partial<Step> = {}): Step => ({
  status, name: "manager:dispatch", stepIndex: 0, agentId: "mgr-1", ...over,
});
const delegate = (i: number, status: string, over: Partial<Step> = {}): Step => ({
  status, name: `delegate:w${i}`, stepIndex: i, agentId: `worker-${i}`, ...over,
});
const seq = (i: number, status: string, over: Partial<Step> = {}): Step => ({
  status, name: `step-${i}`, stepIndex: i, agentId: "agent-1", ...over,
});

beforeEach(() => runFindUnique.mockReset());

/**
 * Honest fake of `prisma.run.findUnique`: applies the `include.steps.where.name.not` the query asks for (the only `where`
 * the old, name-filtering engine used) and the stepIndex order. Against the pre-BRA-111b engine the SEQUENTIAL tests below
 * would see the `manager:dispatch`-named step filtered out here and fail; against the structural engine the query carries
 * no `where`, the DB returns every row, and the step is counted.
 */
const serve = (r: ReturnType<typeof row>) =>
  runFindUnique.mockImplementation(async (args: { include?: { steps?: { where?: { name?: { not?: string } } } } }) => {
    const not = args?.include?.steps?.where?.name?.not;
    return { ...r, steps: r.steps.filter((s) => not === undefined || s.name !== not) };
  });

const entryPoints = [
  ["runGovernanceChecks", () => runGovernanceChecks("run-1", "tenant-1", 0)],
  ["runJobBudgetCheck", () => runJobBudgetCheck("run-1", "tenant-1", 0)],
] as const;

describe("query shape", () => {
  it("the constant matches the row name the hierarchical runner writes", () => {
    expect(MANAGER_DISPATCH_STEP_NAME).toBe("manager:dispatch");
  });

  it.each(entryPoints)("%s reads ALL steps (no name filter at the query), newest first", async (_n, call) => {
    runFindUnique.mockResolvedValue(row([], SEQ));
    await call();
    const arg = runFindUnique.mock.calls[0][0] as { include: { steps: Record<string, unknown> } };
    expect(arg.include.steps).toEqual({ orderBy: { stepIndex: "desc" } });
  });
});

describe("hierarchical run: the manager dispatch row is not a step of work", () => {
  it("loop stop: 4 FAILED delegations + a FAILED manager row do NOT make 5 consecutive failures", async () => {
    runFindUnique.mockResolvedValue(
      row([managerRow("FAILED"), delegate(1, "FAILED"), delegate(2, "FAILED"), delegate(3, "FAILED"), delegate(4, "FAILED")], HIER),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toEqual({ allowed: true });
  });

  it("loop stop still fires on five real consecutive FAILED delegations", async () => {
    runFindUnique.mockResolvedValue(
      row([managerRow("COMPLETED"), ...[1, 2, 3, 4, 5].map((i) => delegate(i, "FAILED"))], HIER),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });
  });

  it("retry: several manager rows (one per attempt, all stepIndex 0) are all dropped", async () => {
    // Each retry writes a new `manager:dispatch` row at stepIndex 0 for the same manager (step-graph.ts documents this).
    runFindUnique.mockResolvedValue(
      row(
        [managerRow("FAILED"), managerRow("FAILED"), managerRow("FAILED"), delegate(1, "FAILED"), delegate(2, "FAILED"), delegate(3, "FAILED"), delegate(4, "FAILED")],
        HIER,
      ),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toEqual({ allowed: true });
  });

  it.each(entryPoints)("%s: step limit does not count the manager row", async (_n, call) => {
    // maxSteps 2: manager (COMPLETED) + 1 COMPLETED delegation = 1 step of work, below the limit.
    runFindUnique.mockResolvedValue(
      row([managerRow("COMPLETED"), delegate(1, "COMPLETED")], HIER, { jobBudget: { maxSteps: 2 } }),
    );
    expect(await call()).toEqual({ allowed: true });
  });

  it.each(entryPoints)("%s: token limit does not count the manager row", async (_n, call) => {
    runFindUnique.mockResolvedValue(
      row(
        [managerRow("COMPLETED", { promptTokens: 900, completionTokens: 900 }), delegate(1, "COMPLETED", { promptTokens: 10, completionTokens: 10 })],
        HIER,
        { jobBudget: { maxTokens: 1000 } },
      ),
    );
    expect(await call()).toEqual({ allowed: true });
  });

  it.each(entryPoints)("%s: step limit still stops on real delegations", async (_n, call) => {
    runFindUnique.mockResolvedValue(
      row([managerRow("COMPLETED"), delegate(1, "COMPLETED"), delegate(2, "COMPLETED")], HIER, { jobBudget: { maxSteps: 2 } }),
    );
    expect(await call()).toMatchObject({ allowed: false, stopType: "hard_stop", details: { stopped: ["steps"] } });
  });

  it("a row that only LOOKS like the manager row is still counted (wrong agent / wrong index)", async () => {
    // 4 FAILED delegations + a FAILED `manager:dispatch` row whose agent is not the pipeline's manager.
    runFindUnique.mockResolvedValue(
      row([managerRow("FAILED", { agentId: "someone-else" }), ...[1, 2, 3, 4].map((i) => delegate(i, "FAILED"))], HIER),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });

    // Same name and agent, but stepIndex 5 (not the dispatch slot).
    runFindUnique.mockResolvedValue(
      row([managerRow("FAILED", { stepIndex: 5 }), ...[1, 2, 3, 4].map((i) => delegate(i, "FAILED"))], HIER),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });
  });

  it("a HIERARCHICAL pipeline without a manager agent never matches (no null === null hole)", async () => {
    runFindUnique.mockResolvedValue(
      row(
        [managerRow("FAILED", { agentId: null }), ...[1, 2, 3, 4].map((i) => delegate(i, "FAILED"))],
        { pipelineType: "HIERARCHICAL", managerAgentId: null },
      ),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });
  });
});

describe("sequential run: a step NAMED manager:dispatch is an ordinary step (BRA-111b)", () => {
  const named = (i: number, status: string, over: Partial<Step> = {}) =>
    seq(i, status, { name: "manager:dispatch", ...over });

  it("loop stop counts it: 5 consecutive FAILED steps, one of them named manager:dispatch, still stop the run", async () => {
    serve(
      row([named(0, "FAILED"), seq(1, "FAILED"), seq(2, "FAILED"), seq(3, "FAILED"), seq(4, "FAILED")], SEQ),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });
  });

  it("loop stop counts it in the middle of the chain too", async () => {
    serve(
      row([seq(0, "FAILED"), seq(1, "FAILED"), named(2, "FAILED"), seq(3, "FAILED"), seq(4, "FAILED")], SEQ),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });
  });

  it("a stepIndex-0 sequential step named manager:dispatch with the pipeline's managerAgentId set is still counted", async () => {
    // A sequential pipeline row can carry a stale managerAgentId (e.g. converted from hierarchical): type decides.
    serve(
      row(
        [named(0, "FAILED", { agentId: "mgr-1" }), seq(1, "FAILED"), seq(2, "FAILED"), seq(3, "FAILED"), seq(4, "FAILED")],
        { pipelineType: "SEQUENTIAL", managerAgentId: "mgr-1" },
      ),
    );
    expect(await runGovernanceChecks("run-1", "tenant-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });
  });

  it.each(entryPoints)("%s: step limit counts it", async (_n, call) => {
    // maxSteps 2: two COMPLETED steps, one of them named manager:dispatch => limit reached.
    serve(row([named(0, "COMPLETED"), seq(1, "COMPLETED")], SEQ, { jobBudget: { maxSteps: 2 } }));
    expect(await call()).toMatchObject({ allowed: false, stopType: "hard_stop", details: { stopped: ["steps"] } });
  });

  it.each(entryPoints)("%s: token limit counts it", async (_n, call) => {
    serve(
      row(
        [named(0, "COMPLETED", { promptTokens: 600, completionTokens: 600 }), seq(1, "COMPLETED", { promptTokens: 1, completionTokens: 1 })],
        SEQ,
        { jobBudget: { maxTokens: 1000 } },
      ),
    );
    expect(await call()).toMatchObject({ allowed: false, stopType: "hard_stop", details: { stopped: ["tokens"] } });
  });
});
