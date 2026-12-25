/**
 * AJS-09 b — the sequential runner pins the milestone plan before its first step (MILESTONE_EVIDENCE_GATE).
 * Real processRun and real pin code; persistence, the queue and executeStep are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PIN = "run.milestone_plan_pinned";
const h = vi.hoisted(() => ({
  processor: null as null | ((job: unknown) => Promise<void>),
  row: {} as Record<string, any>,
  steps: [] as any[],
  log: [] as any[],
  events: [] as any[],
  started: false,
  executeStep: vi.fn(),
  readPins: vi.fn(),
}));

vi.mock("../../../lib/queue", () => ({
  runQueue: { add: vi.fn() },
  scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown) => Promise<void>) => { h.processor = p; },
}));
vi.mock("../../../lib/db", () => {
  const prisma = {
    run: {
      findUnique: vi.fn(async (q: any) => q.select?.status ? { status: h.row.status } : {
        ...h.row, pipelineId: "p1", trigger: "MANUAL", input: {},
        pipeline: { name: "P", pipelineType: "SEQUENTIAL", steps: h.steps, company: { tenantId: "t1", agents: [] } },
      }),
      findFirst: vi.fn(async (q: any) => Object.fromEntries(Object.keys(q.select ?? {}).map((k) => [k, h.row[k] ?? null]))),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const want = where.status?.in ?? (where.status ? [where.status] : null);
        if (want && !want.includes(h.row.status)) return { count: 0 };
        Object.assign(h.row, data);
        return { count: 1 };
      }),
      update: vi.fn(async () => ({})),
    },
    runStep: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => h.started ? { id: "s0" } : null),
      aggregate: vi.fn(async () => ({ _sum: { costUsd: null } })),
    },
    approval: { findFirst: async () => null, findMany: async () => [] }, $queryRaw: async () => [], // no open approval
    activityLog: {
      create: vi.fn(async ({ data }: any) => { h.log.push(data); }),
      createMany: vi.fn(async ({ data }: any) => { h.log.push(...data); }),
      findMany: h.readPins,
    },
  };
  return { prisma, tenantTx: async (fn: (tx: unknown) => unknown) => fn(prisma) };
});
vi.mock("../executor", () => ({
  executeStep: h.executeStep,
  checkGovernance: async () => ({ allowed: true }),
  planResume: () => ({ skip: new Set(), seededCost: 0 }),
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async (_id: string, e: any) => h.events.push(e.type)) }));
vi.mock("../../billing/metering", () => ({ incrementMeter: vi.fn(), checkQuota: vi.fn(), claimQuota: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../config/env", () => ({ env: { SCHEDULER_TZ: "UTC" } }));
vi.mock("../../../lib/telemetry", () => {
  const c = { add: vi.fn(), record: vi.fn() };
  return {
    withSpan: vi.fn(), runCounter: c, runCompletedCounter: c, runFailedCounter: c, runDurationHistogram: c,
    runCostHistogram: c, governanceStopCounter: c,
  };
});

import { initPipelineRunner } from "../runner";

const run = (extra: object = {}) => h.processor!({ id: "j1", data: { runId: "run-1", tenantId: "t1" }, ...extra });
const pins = () => h.log.filter((r) => r.action === PIN);
const refused = () => h.log.filter((r) => r.action === "run.milestone_plan_refused");

beforeEach(() => {
  process.env.MILESTONE_EVIDENCE_GATE = "true";
  Object.assign(h, {
    log: [], events: [], started: false,
    row: { id: "run-1", status: "PENDING", state: null, retryCount: 0, jobBudget: null },
    steps: [{ name: "design", order: 0, agentRole: "pm", config: { milestone: true } }, { name: "build", order: 1, agentRole: "dev" }],
  });
  h.executeStep.mockReset().mockResolvedValue({ stepId: "st1", status: "COMPLETED", reasoning: "r", output: {}, costUsd: 0, toolCallIds: [] });
  h.readPins.mockReset().mockImplementation(async () => pins());
  initPipelineRunner();
});
afterEach(() => { delete process.env.MILESTONE_EVIDENCE_GATE; });

describe("AJS-09 b: the runner pins the plan at run start", () => {
  it("the pin exists before the first step; a second delivery of the same plan reuses it", async () => {
    const seen: number[] = [];
    h.executeStep.mockImplementation(async () => { seen.push(pins().length); return { stepId: "s", status: "COMPLETED", reasoning: "r", output: {}, costUsd: 0, toolCallIds: [] }; });
    await run();
    expect(seen).toEqual([1, 1]);
    expect(h.row.status).toBe("COMPLETED");
    Object.assign(h.row, { status: "RUNNING" });
    h.started = true;
    await run();
    expect(pins()).toHaveLength(1);
    expect(h.row.status).toBe("COMPLETED");
  });

  it("steps without a pin (flag turned on mid-run): FAILED with one audit row and one event, no step runs", async () => {
    h.row.status = "RUNNING";
    h.started = true;
    await run();
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.row).toMatchObject({ status: "FAILED", error: expect.stringContaining("started before its milestones") });
    expect(refused()).toHaveLength(1);
    expect(h.events.filter((e) => e === "RUN_FAILED")).toHaveLength(1);
    expect(pins()).toEqual([]);
  });

  it("a pin written by a concurrent delivery between the two reads is honoured, not taken for a late pin", async () => {
    await run();
    const pin = pins();
    Object.assign(h.row, { status: "RUNNING" });
    h.started = true;
    h.readPins.mockReset().mockResolvedValueOnce([]).mockResolvedValue(pin);
    await run();
    expect(h.row.status).toBe("COMPLETED");
  });

  it("a run stopped during the check keeps its status: no FAILED, no audit, no event", async () => {
    h.row.status = "RUNNING";
    h.started = true;
    h.readPins.mockImplementation(async () => { h.row.status = "CANCELLED"; return []; });
    await run();
    expect(h.row.status).toBe("CANCELLED");
    expect(refused()).toEqual([]);
    expect(h.events).not.toContain("RUN_FAILED");
    expect(h.executeStep).not.toHaveBeenCalled();
  });

  it("an unreadable pin goes back to the queue while attempts are left; the last one fails the run. No step either way", async () => {
    h.readPins.mockRejectedValue(new Error("db down"));
    await expect(run({ attemptsMade: 0, opts: { attempts: 2 } })).rejects.toThrow("db down");
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.row.status).toBe("RUNNING");
    await run({ attemptsMade: 1, opts: { attempts: 2 } });
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.row).toMatchObject({ status: "FAILED", error: expect.stringContaining("could not read") });
    expect(refused()).toHaveLength(1);
  });

  it("flag OFF: nothing is read or pinned", async () => {
    delete process.env.MILESTONE_EVIDENCE_GATE;
    await run();
    expect(h.readPins).not.toHaveBeenCalled();
    expect(pins()).toEqual([]);
    expect(h.row.status).toBe("COMPLETED");
  });
});
