/**
 * BRA-225 — the runner's resume read of already-COMPLETED steps (`priorCompleted`) carries the run's tenant in the query
 * itself (defence in depth, rule #10): a completed step of another tenant is never seeded / skipped.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  processor: null as null | ((job: unknown) => Promise<void>),
  findManyWheres: [] as any[],
  rows: [] as any[],
}));

vi.mock("../../../lib/queue", () => ({
  runQueue: { add: vi.fn() },
  scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown) => Promise<void>) => { h.processor = p; },
}));

function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) return row[k] !== undefined && matches(row[k], v);
    return row[k] === v;
  });
}

vi.mock("../../../lib/db", () => {
  const prisma = {
    // Allow the run ownership claim, heartbeat and release through this tenant-scoped fake.
    $executeRaw: vi.fn(async (_sql: TemplateStringsArray, ...values: unknown[]) =>
      values.includes("run-1") && values.includes("t1") ? 1 : 0),
    run: {
      findUnique: vi.fn(async (args: any) => {
        if (args.select?.status) return { status: "RUNNING" };
        return {
          id: "run-1", status: "PENDING", pipelineId: "pipe-1", trigger: "MANUAL", input: {}, retryCount: 0, jobBudget: null,
          pipeline: { name: "P", pipelineType: "SEQUENTIAL", steps: [{ name: "s1", order: 0, agentRole: "op", config: {} }], company: { tenantId: "t1", agents: [] } },
        };
      }),
      findFirst: vi.fn(async (args: any) => {
        const row: Record<string, any> = { id: "run-1", status: "PENDING", state: null, retryCount: 0, jobBudget: null };
        return Object.fromEntries(Object.keys(args?.select ?? {}).map((k) => [k, row[k] ?? null]));
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async () => ({})),
    },
    runStep: {
      findMany: vi.fn(async (a: any) => { h.findManyWheres.push(a.where); return h.rows.filter((r) => matches(r, a.where)); }),
      aggregate: vi.fn(async () => ({ _sum: { costUsd: null } })),
    },
    activityLog: { create: vi.fn(async () => ({})) },
  };
  return { prisma, tenantTx: async (fn: (tx: unknown) => unknown) => fn(prisma) };
});

const executeStep = vi.hoisted(() => vi.fn());
vi.mock("../executor", () => ({
  executeStep,
  checkGovernance: vi.fn(async () => ({ allowed: true })),
  planResume: (rows: Array<{ stepIndex: number }>) => ({ skip: new Set(rows.map((r) => r.stepIndex)), seededCost: 0 }),
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async () => {}) }));
vi.mock("../../billing/metering", () => ({ incrementMeter: vi.fn(), checkQuota: vi.fn(), claimQuota: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../config/env", () => ({ env: { SCHEDULER_TZ: "UTC" } }));
vi.mock("../../../lib/telemetry", () => {
  const c = { add: vi.fn(), record: vi.fn() };
  return { withSpan: vi.fn(), runCounter: c, runCompletedCounter: c, runFailedCounter: c, runDurationHistogram: c, runCostHistogram: c, governanceStopCounter: c };
});

import { initPipelineRunner } from "../runner";

const done = (tenantId: string) => ({
  id: "rs-0", runId: "run-1", status: "COMPLETED", stepIndex: 0, output: { x: 1 }, costUsd: 0.01,
  run: { pipeline: { company: { tenantId } } },
});

beforeEach(() => {
  h.findManyWheres.length = 0;
  h.rows = [];
  executeStep.mockReset().mockResolvedValue({ stepId: "st1", status: "COMPLETED", reasoning: "r", output: {}, costUsd: 0, toolCallIds: [] });
  initPipelineRunner();
});

const priorWhere = () => h.findManyWheres.find((w) => w.status === "COMPLETED");

describe("runner priorCompleted read is bound to the run's tenant", () => {
  it("carries the run -> pipeline -> company -> tenantId hop in the where", async () => {
    await h.processor!({ id: "j1", data: { runId: "run-1", tenantId: "t1" } });
    expect(priorWhere()).toMatchObject({ runId: "run-1", status: "COMPLETED", run: { pipeline: { company: { tenantId: "t1" } } } });
  });

  it("does not skip/seed from a completed step of another tenant (the step still runs)", async () => {
    h.rows = [done("t2")];
    await h.processor!({ id: "j1", data: { runId: "run-1", tenantId: "t1" } });
    expect(executeStep).toHaveBeenCalledTimes(1);
  });

  it("skips the run's own completed step", async () => {
    h.rows = [done("t1")];
    await h.processor!({ id: "j1", data: { runId: "run-1", tenantId: "t1" } });
    expect(executeStep).not.toHaveBeenCalled();
  });
});
