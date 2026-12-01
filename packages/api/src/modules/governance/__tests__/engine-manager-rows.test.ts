/**
 * BRA-111 — the hierarchical runner's `manager:dispatch` bookkeeping row must not count as a "step" for the
 * governance engine: a FAILED manager row would feed the loop stop's consecutive-failure chain, and a COMPLETED
 * one would inflate the job budget's step counter. Both engine entry points exclude it at the query.
 * Persistence is synthetic (the query's `where` is what is asserted, plus the engine's behaviour on the rows).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const runFindUnique = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findUnique: (...a: unknown[]) => runFindUnique(...a) },
    activityLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

import { MANAGER_DISPATCH_STEP_NAME, runGovernanceChecks, runJobBudgetCheck } from "../engine";

const row = (steps: unknown[] = [], over: Record<string, unknown> = {}) => ({
  id: "run-1", jobBudget: null, budgetUsd: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps,
  pipeline: { company: { id: "co-1", tenantId: "tenant-1" } }, ...over,
});

beforeEach(() => runFindUnique.mockReset());

describe("manager:dispatch rows are excluded from governance step reads", () => {
  it("the constant matches the row name the hierarchical runner writes", async () => {
    expect(MANAGER_DISPATCH_STEP_NAME).toBe("manager:dispatch");
  });

  it.each([
    ["runGovernanceChecks", () => runGovernanceChecks("run-1", 0)],
    ["runJobBudgetCheck", () => runJobBudgetCheck("run-1", 0)],
  ])("%s asks Prisma for steps WITHOUT the manager row", async (_n, call) => {
    runFindUnique.mockResolvedValue(row());
    await call();
    const arg = runFindUnique.mock.calls[0][0] as { include: { steps: { where: unknown; orderBy: unknown } } };
    expect(arg.include.steps.where).toEqual({ name: { not: "manager:dispatch" } });
    expect(arg.include.steps.orderBy).toEqual({ stepIndex: "desc" });
  });

  it("loop stop still fires on five real consecutive FAILED steps (the filter did not blunt it)", async () => {
    const failed = Array.from({ length: 5 }, (_, i) => ({ status: "FAILED", name: `delegate:w${i}`, stepIndex: 5 - i }));
    runFindUnique.mockResolvedValue(row(failed));
    expect(await runGovernanceChecks("run-1", 0)).toMatchObject({ allowed: false, stopType: "loop_stop" });
  });
});
