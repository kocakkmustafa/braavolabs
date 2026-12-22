/** ENT-06 c: a failed read of the `run.budget` record neither stops a healthy run nor raises its limit. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ run: vi.fn(), record: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findFirst: (...a: unknown[]) => m.run(...a) },
    activityLog: { findFirst: (...a: unknown[]) => m.record(...a), create: vi.fn().mockResolvedValue({}) },
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({}),
}));

import { DEFAULT_GOVERNANCE_CONFIG } from "@ai-company-os/core";
import { runGovernanceChecks } from "../engine";

const check = (cost: number) => runGovernanceChecks("r", "t", cost, { ...DEFAULT_GOVERNANCE_CONFIG, enabledStops: ["cost_anomaly_stop"] });
const down = () => Promise.reject(new Error("synthetic read failure"));

describe("cost anomaly stop when run.budget cannot be read", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.record.mockReset();
    m.run.mockResolvedValue({ id: "r", budgetUsd: 10, jobBudget: null, startedAt: null, steps: [], pipeline: { company: { id: "c", tenantId: "t" } } });
  });

  it("reads again: a run inside its admitted budget goes on, one above 120% stops", async () => {
    m.record.mockImplementationOnce(down).mockResolvedValue({ id: "row" });
    expect(await check(10)).toEqual({ allowed: true });
    expect(m.record).toHaveBeenCalledTimes(2);
    expect(m.record).toHaveBeenLastCalledWith({ where: { tenantId: "t", resource: "run", resourceId: "r", action: "run.budget" }, select: { id: true } });
    m.record.mockImplementationOnce(down);
    expect(await check(12.5)).toMatchObject({ allowed: false, details: { threshold: 12 } });
  });

  it("a record that is not there is an answer: no second read, the old share", async () => {
    m.record.mockResolvedValue(null);
    const stop = await check(2.5);
    expect(stop).toMatchObject({ allowed: false, stopType: "cost_anomaly_stop", details: { threshold: 2 } });
    expect(stop.details).not.toHaveProperty("budgetRecord");
    expect(m.record).toHaveBeenCalledTimes(1);
  });

  it("a record that stays unreadable never raises the limit, and the stop says so", async () => {
    m.record.mockImplementation(down);
    expect(await check(2.5)).toMatchObject({ allowed: false, details: { threshold: 2, budgetRecord: "unreadable" } });
    expect(m.record).toHaveBeenCalledTimes(2);
  });

  it("a run without a budget reads nothing", async () => {
    m.run.mockResolvedValue({ id: "r", budgetUsd: null, jobBudget: null, startedAt: null, steps: [], pipeline: { company: { id: "c", tenantId: "t" } } });
    expect(await check(100)).toEqual({ allowed: true });
    expect(m.record).not.toHaveBeenCalled();
  });
});
