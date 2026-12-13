/**
 * BRA-111b — step names the hierarchical runner writes for its own bookkeeping rows (`manager:dispatch`,
 * `delegate:*`) are reserved: rejected where user/AI-written step definitions are stored (create, PATCH,
 * revision restore), and the structural manager-row test never matches a sequential pipeline.
 * Router handlers are exercised directly, same zero-network harness as pipeline-router-schedule.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const companyFindFirst = vi.hoisted(() => vi.fn());
const pipelineCreate = vi.hoisted(() => vi.fn());
const pipelineFindUnique = vi.hoisted(() => vi.fn());
const pipelineUpdate = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const activityLogFindMany = vi.hoisted(() => vi.fn());
const tenantTxMock = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    company: { findFirst: (...a: unknown[]) => companyFindFirst(...a) },
    pipeline: {
      create: (...a: unknown[]) => pipelineCreate(...a),
      findUnique: (...a: unknown[]) => pipelineFindUnique(...a),
      update: (...a: unknown[]) => pipelineUpdate(...a),
    },
    activityLog: {
      create: (...a: unknown[]) => activityLogCreate(...a),
      findMany: (...a: unknown[]) => activityLogFindMany(...a),
    },
  },
  tenantTx: (...a: unknown[]) => tenantTxMock(...a),
}));

vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../runner", () => ({
  enqueueRun: vi.fn(),
  registerSchedule: vi.fn().mockResolvedValue(undefined),
  removeSchedule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../lib/queue", () => ({
  runQueue: { getJobSchedulers: vi.fn().mockResolvedValue([]) },
  scheduleQueue: { getJobSchedulers: vi.fn().mockResolvedValue([]) },
}));
vi.mock("../../billing/metering", () => ({ claimQuota: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({ default: class {} }));
vi.mock("../../../config/env", () => ({ env: { CLAUDE_MODEL: "claude-x" } }));
vi.mock("../../../services/ai-client", () => ({ getTenantAIConfig: vi.fn() }));
vi.mock("../../../lib/modelPricing", () => ({ estimatePipelineCostUsd: vi.fn() }));

import { pipelineRouter } from "../router";
import {
  assertNoReservedStepNames,
  isManagerDispatchRow,
  isReservedStepName,
} from "../reserved-step-names";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void> | void;
}

async function invoke(handler: any, req: any) {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  let nextErr: any = undefined;
  await handler(
    { auth: { tenantId: "tenant-1", userId: "user-1", role: "admin" }, params: {}, body: {}, query: {}, ...req },
    res,
    (err?: any) => { nextErr = err; },
  );
  return { res, nextErr };
}

const step = (name: string) => ({ name, agentRole: "worker", order: 0 });

beforeEach(() => {
  vi.clearAllMocks();
  companyFindFirst.mockResolvedValue({ id: "co-1", tenantId: "tenant-1" });
  activityLogCreate.mockResolvedValue({});
});

describe("isReservedStepName / assertNoReservedStepNames", () => {
  it.each([
    "manager:dispatch",
    "  Manager:Dispatch  ",
    "MANAGER:DISPATCH",
    "delegate:",
    "delegate:worker",
    "Delegate:Worker",
    " delegate:x",
  ])("%j is reserved", (name) => {
    expect(isReservedStepName(name)).toBe(true);
  });

  it.each(["manager", "manager-dispatch", "dispatch", "delegate", "delegates:x", "my delegate:x", "analyze_trends", "", 42, null, undefined])(
    "%j is not reserved",
    (name) => {
      expect(isReservedStepName(name)).toBe(false);
    },
  );

  it("throws a 422 naming the step; passes clean lists and non-arrays through", () => {
    expect(() => assertNoReservedStepNames([step("ok"), step("manager:dispatch")])).toThrowError(
      expect.objectContaining({ statusCode: 422 }),
    );
    expect(() => assertNoReservedStepNames([step("ok"), step("delegate:w")])).toThrowError(/reserved/);
    expect(() => assertNoReservedStepNames([step("a"), step("b")])).not.toThrow();
    expect(() => assertNoReservedStepNames([])).not.toThrow();
    expect(() => assertNoReservedStepNames(undefined)).not.toThrow();
    expect(() => assertNoReservedStepNames(null)).not.toThrow();
    expect(() => assertNoReservedStepNames("manager:dispatch")).not.toThrow(); // schema validation's job, not ours
    expect(() => assertNoReservedStepNames([null, 3, "x", {}])).not.toThrow();
  });

  it("truncates a very long reserved name in the message", () => {
    const long = `delegate:${"x".repeat(5000)}`;
    try {
      assertNoReservedStepNames([step(long)]);
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(String(e.message).length).toBeLessThan(400);
    }
  });
});

describe("isManagerDispatchRow (structural)", () => {
  const mgrRow = { name: "manager:dispatch", stepIndex: 0, agentId: "mgr-1" };
  const hier = { pipelineType: "HIERARCHICAL", managerAgentId: "mgr-1" };

  it("matches only the manager's stepIndex-0 row of a HIERARCHICAL pipeline", () => {
    expect(isManagerDispatchRow(mgrRow, hier)).toBe(true);
  });

  it.each([
    ["sequential pipeline", mgrRow, { pipelineType: "SEQUENTIAL", managerAgentId: null }],
    ["sequential pipeline with stale managerAgentId", mgrRow, { pipelineType: "SEQUENTIAL", managerAgentId: "mgr-1" }],
    ["other agent", { ...mgrRow, agentId: "x" }, hier],
    ["null agent vs null manager", { ...mgrRow, agentId: null }, { pipelineType: "HIERARCHICAL", managerAgentId: null }],
    ["not the dispatch slot", { ...mgrRow, stepIndex: 1 }, hier],
    ["a delegate row", { name: "delegate:w", stepIndex: 1, agentId: "w" }, hier],
    ["other name", { ...mgrRow, name: "Manager:Dispatch" }, hier],
  ])("does not match: %s", (_label, row, pipeline) => {
    expect(isManagerDispatchRow(row, pipeline)).toBe(false);
  });
});

describe("POST /pipelines — create rejects reserved names", () => {
  const handler = getHandler(pipelineRouter, "post", "/");

  it.each(["manager:dispatch", "delegate:anything"])("%s → 422, nothing written", async (name) => {
    const { nextErr, res } = await invoke(handler, {
      body: { companyId: "co-1", name: "p", steps: [step("fine"), step(name)] },
    });
    expect(nextErr).toMatchObject({ statusCode: 422 });
    expect(res.statusCode).not.toBe(201);
    expect(pipelineCreate).not.toHaveBeenCalled();
  });

  it("a normal step list is still created", async () => {
    pipelineCreate.mockResolvedValue({ id: "pipe-1", trigger: "MANUAL", enabled: true, schedule: null });
    const { nextErr, res } = await invoke(handler, {
      body: { companyId: "co-1", name: "p", steps: [step("analyze"), step("manager")] },
    });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(201);
  });
});

describe("PATCH /pipelines/:id — update rejects reserved names", () => {
  const handler = getHandler(pipelineRouter, "patch", "/:id");

  beforeEach(() => {
    pipelineFindUnique.mockResolvedValue({
      id: "pipe-1",
      steps: [step("old")],
      trigger: "MANUAL",
      enabled: true,
      schedule: null,
      company: { id: "co-1", tenantId: "tenant-1" },
    });
  });

  it.each(["manager:dispatch", "Delegate:x"])("%s → 422, pipeline not updated", async (name) => {
    const { nextErr } = await invoke(handler, { params: { id: "pipe-1" }, body: { steps: [step(name)] } });
    expect(nextErr).toMatchObject({ statusCode: 422 });
    expect(pipelineUpdate).not.toHaveBeenCalled();
    expect(activityLogCreate).not.toHaveBeenCalled();
  });

  it("a patch without steps is unaffected by an existing legacy reserved name", async () => {
    pipelineFindUnique.mockResolvedValue({
      id: "pipe-1",
      steps: [step("manager:dispatch")],
      trigger: "MANUAL",
      enabled: true,
      schedule: null,
      company: { id: "co-1", tenantId: "tenant-1" },
    });
    pipelineUpdate.mockResolvedValue({ id: "pipe-1", trigger: "MANUAL", enabled: false, schedule: null });
    const { nextErr } = await invoke(handler, { params: { id: "pipe-1" }, body: { enabled: false } });
    expect(nextErr).toBeUndefined();
    expect(pipelineUpdate).toHaveBeenCalled();
  });
});

describe("POST /pipelines/:id/revisions/restore — snapshot with a reserved name is not restored", () => {
  const handler = getHandler(pipelineRouter, "post", "/:id/revisions/restore");

  beforeEach(() => {
    pipelineFindUnique.mockResolvedValue({
      id: "pipe-1",
      steps: [step("current")],
      company: { id: "co-1", tenantId: "tenant-1" },
    });
  });

  it("422 and no transaction when the chosen snapshot carries a reserved name", async () => {
    activityLogFindMany.mockResolvedValue([
      { id: "rev-1", details: { previousSteps: [step("fine"), step("manager:dispatch")] } },
    ]);
    const { nextErr } = await invoke(handler, { params: { id: "pipe-1" }, body: { index: 0 } });
    expect(nextErr).toMatchObject({ statusCode: 422 });
    expect(tenantTxMock).not.toHaveBeenCalled();
  });

  it("a clean snapshot proceeds to the restore transaction", async () => {
    activityLogFindMany.mockResolvedValue([{ id: "rev-2", details: { previousSteps: [step("fine")] } }]);
    tenantTxMock.mockResolvedValue({ id: "pipe-1", steps: [step("fine")] });
    const { nextErr } = await invoke(handler, { params: { id: "pipe-1" }, body: { index: 0 } });
    expect(nextErr).toBeUndefined();
    expect(tenantTxMock).toHaveBeenCalledTimes(1);
  });
});
