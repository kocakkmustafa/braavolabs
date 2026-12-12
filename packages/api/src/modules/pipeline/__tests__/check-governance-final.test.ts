/**
 * BRA-155 — `checkGovernance(..., { finalJobBudget: true })`: the STRICT end-of-run job-budget check the
 * sequential runner makes after its last order group (the per-group check cannot see the last group's spend).
 * Real governance engine; persistence is synthetic. Strict = only an OVERSHOOT stops: reaching the limit while
 * finishing is a success. The default (pre-group) call keeps running the full engine unchanged.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const runFindUnique = vi.hoisted(() => vi.fn());
const activityCreate = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findFirst: (...a: unknown[]) => runFindUnique(...a) },
    activityLog: { create: (...a: unknown[]) => activityCreate(...a), findFirst: vi.fn().mockResolvedValue(null) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]) },
    runStep: { create: vi.fn(), update: vi.fn() },
    handoffLedger: { findFirst: vi.fn() },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../agent/claude", () => ({ runAgentLoop: vi.fn(), HandoffInterrupt: class HandoffInterrupt extends Error {}, buildHandoffResumeNote: vi.fn() }));
vi.mock("../../../services/provider-chain", () => ({ isHandoffTriggerEligible: () => false }));

import { checkGovernance } from "../executor";

const runRow = (over: Record<string, unknown> = {}) => ({
  id: "run-1", jobBudget: null, budgetUsd: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps: [],
  pipeline: { company: { id: "co-1", tenantId: "tenant-1" } }, ...over,
});

beforeEach(() => {
  runFindUnique.mockReset();
  activityCreate.mockReset().mockResolvedValue({});
});

describe("BRA-212: checkGovernance hands the caller's tenant to the engine", () => {
  const readTenants = () => runFindUnique.mock.calls.map((c) => (c[0] as { where: { id: string; pipeline: { company: { tenantId: string } } } }).where);
  it.each([["normal path", undefined], ["final path", { finalJobBudget: true }]])("%s: the run read is bound to tenant-2", async (_n, opts) => {
    runFindUnique.mockResolvedValue(runRow());
    await checkGovernance("run-1", "tenant-2", 0, opts);
    expect(readTenants()).toEqual([{ id: "run-1", pipeline: { company: { tenantId: "tenant-2" } } }]);
  });
});

describe("checkGovernance final job-budget mode", () => {
  it("overshoot of maxUsd → not allowed, with the reason; the stop is audited", async () => {
    runFindUnique.mockResolvedValue(runRow({ jobBudget: { maxUsd: 0.5 } }));
    const res = await checkGovernance("run-1", "tenant-1", 0.6, { finalJobBudget: true });
    expect(res.allowed).toBe(false);
    expect(res.reason).toMatch(/budget/i);
    expect(activityCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "governance.job_budget" }) }));
  });

  it("finishing exactly AT the limit is a success (strict: only an overshoot stops)", async () => {
    runFindUnique.mockResolvedValue(runRow({ jobBudget: { maxUsd: 0.5 } }));
    expect((await checkGovernance("run-1", "tenant-1", 0.5, { finalJobBudget: true })).allowed).toBe(true);
  });

  it("under the limit, and a run with no job budget, pass", async () => {
    runFindUnique.mockResolvedValue(runRow({ jobBudget: { maxUsd: 0.5 } }));
    expect((await checkGovernance("run-1", "tenant-1", 0.1, { finalJobBudget: true })).allowed).toBe(true);
    runFindUnique.mockResolvedValue(runRow());
    expect((await checkGovernance("run-1", "tenant-1", 99, { finalJobBudget: true })).allowed).toBe(true);
  });

  it("a malformed stored budget fails closed (not allowed)", async () => {
    runFindUnique.mockResolvedValue(runRow({ jobBudget: { maxUsd: "lots" } }));
    expect((await checkGovernance("run-1", "tenant-1", 0, { finalJobBudget: true })).allowed).toBe(false);
  });

  it("a run that cannot be loaded fails closed", async () => {
    runFindUnique.mockResolvedValue(null);
    expect((await checkGovernance("ghost", "tenant-1", 0, { finalJobBudget: true })).allowed).toBe(false);
  });

  it("the final mode does NOT run the org-wide risk stops (cost anomaly would stop a 0.3 run on a 1.0 budget; final mode must not)", async () => {
    runFindUnique.mockResolvedValue(runRow({ budgetUsd: 1 }));
    expect((await checkGovernance("run-1", "tenant-1", 0.3, { finalJobBudget: true })).allowed).toBe(true);
    // ...while the default pre-group call still enforces them (unchanged behaviour)
    expect((await checkGovernance("run-1", "tenant-1", 0.3)).allowed).toBe(false);
  });
});
