/**
 * BRA-212 — the governance engine reads the run bound to the CALLER's tenant. A run id that belongs to another tenant
 * is indistinguishable from a missing one ("Run not found", fail closed) and the run's data is never read.
 * Persistence is an honest fake: `prisma.run.findFirst` applies the tenant condition of the query to a two-tenant store.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; pipeline: { company: { id: string; tenantId: string } } & Record<string, unknown> } & Record<string, unknown>;
const store = vi.hoisted(() => ({ rows: [] as unknown[] }));
const runFindFirst = vi.hoisted(() => vi.fn());
const runFindUnique = vi.hoisted(() => vi.fn());
const activityCreate = vi.hoisted(() => vi.fn());
const activityFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findFirst: (...a: unknown[]) => runFindFirst(...a), findUnique: (...a: unknown[]) => runFindUnique(...a) },
    activityLog: { create: (...a: unknown[]) => activityCreate(...a), findFirst: (...a: unknown[]) => activityFindFirst(...a) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

import { runGovernanceChecks, runJobBudgetCheck } from "../engine";

const row = (id: string, tenantId: string, over: Record<string, unknown> = {}): Row => ({
  id, jobBudget: null, budgetUsd: 10, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps: [],
  pipeline: { pipelineType: "SEQUENTIAL", managerAgentId: null, company: { id: `co-${tenantId}`, tenantId } }, ...over,
});

beforeEach(() => {
  runFindFirst.mockReset();
  runFindUnique.mockReset();
  activityCreate.mockReset().mockResolvedValue({});
  activityFindFirst.mockReset().mockResolvedValue(null);
  store.rows = [row("run-A", "tenant-a"), row("run-B", "tenant-b", { jobBudget: { maxUsd: 1 } })];
  // Honest fake: only the tenant condition of the query decides what comes back.
  runFindFirst.mockImplementation(async (args: { where: { id: string; pipeline?: { company?: { tenantId?: string } } } }) =>
    (store.rows as Row[]).find((r) => r.id === args.where.id && (args.where.pipeline?.company?.tenantId === undefined || r.pipeline.company.tenantId === args.where.pipeline.company.tenantId)) ?? null);
});

const entryPoints = [
  ["runGovernanceChecks", (runId: string, tenantId: string, cost = 0) => runGovernanceChecks(runId, tenantId, cost)],
  ["runJobBudgetCheck", (runId: string, tenantId: string, cost = 0) => runJobBudgetCheck(runId, tenantId, cost)],
] as const;

describe.each(entryPoints)("%s", (_n, call) => {
  it("another tenant's run id → not allowed, 'Run not found', nothing audited or pushed", async () => {
    const res = await call("run-B", "tenant-a", 50);
    expect(res).toEqual({ allowed: false, stopType: "hard_stop", reason: "Run not found" });
    expect(activityCreate).not.toHaveBeenCalled();
  });

  it("the answer for a foreign run equals the answer for a run that does not exist", async () => {
    expect(await call("run-B", "tenant-a", 50)).toEqual(await call("ghost", "tenant-a", 50));
  });

  it("the read is tenant-bound and never goes through an unscoped findUnique", async () => {
    await call("run-B", "tenant-a");
    expect(runFindUnique).not.toHaveBeenCalled();
    expect(runFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "run-B", pipeline: { company: { tenantId: "tenant-a" } } } }));
  });

  it("own tenant: unchanged results (allowed under the limits, stopped over them)", async () => {
    expect(await call("run-A", "tenant-a", 1)).toEqual({ allowed: true });
    expect(await call("run-B", "tenant-b", 5)).toMatchObject({ allowed: false, stopType: "hard_stop" });
    expect(activityCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ tenantId: "tenant-b", action: "governance.job_budget" }) }));
  });
});

describe("hard stop marker lookup (BRA-212)", () => {
  it("is bound to the run's tenant", async () => {
    await runGovernanceChecks("run-A", "tenant-a", 0);
    expect(activityFindFirst).toHaveBeenCalledWith({ where: { tenantId: "tenant-a", resourceId: "run-A", action: "governance.hard_stop" } });
  });

  it("a hard-stop marker of ANOTHER tenant for the same run id does not stop the run", async () => {
    const markers = [{ tenantId: "tenant-b", resourceId: "run-A", action: "governance.hard_stop" }];
    activityFindFirst.mockImplementation(async (a: { where: Record<string, unknown> }) =>
      markers.find((m) => Object.entries(a.where).every(([k, v]) => (m as Record<string, unknown>)[k] === v)) ?? null);
    expect(await runGovernanceChecks("run-A", "tenant-a", 0)).toEqual({ allowed: true });
    markers.push({ tenantId: "tenant-a", resourceId: "run-A", action: "governance.hard_stop" });
    expect(await runGovernanceChecks("run-A", "tenant-a", 0)).toMatchObject({ allowed: false, stopType: "hard_stop" });
  });
});

describe("types", () => {
  it("a tenant-less call does not compile", () => {
    // @ts-expect-error tenantId is required (BRA-212)
    const noTenant = () => runGovernanceChecks("run-A", 0);
    // @ts-expect-error tenantId is required (BRA-212)
    const noTenantBudget = () => runJobBudgetCheck("run-A", 0);
    expect(typeof noTenant).toBe("function");
    expect(typeof noTenantBudget).toBe("function");
  });
});
