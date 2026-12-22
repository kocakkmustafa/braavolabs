/**
 * BRA-225 — run-step reads that start from a caller-supplied id carry the tenant in the query itself.
 *
 *  - POST /runs/steps/:id/rollback and /rerun: the step is looked up with the acting tenant in the `where`
 *    (a foreign tenant's step is "not found", exactly like a missing id), and nothing is written for it.
 *  (The handoff reads are covered in handoff.test.ts.)
 * Persistence is an honest in-memory fake: it evaluates the `where` the code sends (id + the run -> pipeline ->
 * company -> tenantId hop). The "read carries the tenant" test is what fails against the old query; the 404 / own-step
 * tests are behaviour guards that also hold through the post-read tenant compare, which stays as defence in depth.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type StepRow = {
  id: string; runId: string; name: string; stepIndex: number; status: string; input: unknown; completedAt: Date | null;
  transcript: unknown;
  run: { status: string; pipeline: { steps: unknown[]; company: { tenantId: string } } };
};

const m = vi.hoisted(() => ({
  rows: [] as unknown[],
  findUniqueWheres: [] as unknown[],
  findFirstWheres: [] as unknown[],
  stepUpdate: vi.fn(),
  stepUpdateMany: vi.fn(),
  handoffFindFirst: vi.fn(),
  activityCreate: vi.fn(),
  executeStep: vi.fn(),
}));

/** Evaluate the part of a Prisma `where` these queries use: scalar equality, `in`, and the run.pipeline.company.tenantId hop. */
function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in (v as object)) return ((v as any).in as unknown[]).includes(row[k]);
      return row[k] !== undefined && matches(row[k], v);
    }
    return row[k] === v;
  });
}

vi.mock("../../../lib/db", () => ({
  prisma: {
    runStep: {
      findUnique: async (a: { where: unknown }) => {
        m.findUniqueWheres.push(a.where);
        return (m.rows as StepRow[]).find((r) => matches(r, a.where)) ?? null;
      },
      findFirst: async (a: { where: unknown }) => {
        m.findFirstWheres.push(a.where);
        return (m.rows as StepRow[]).find((r) => matches(r, a.where)) ?? null;
      },
      update: (...a: unknown[]) => m.stepUpdate(...a),
      updateMany: (...a: unknown[]) => m.stepUpdateMany(...a),
    },
    handoffLedger: { findFirst: (...a: unknown[]) => m.handoffFindFirst(...a) },
    activityLog: { create: (...a: unknown[]) => m.activityCreate(...a) },
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../pipeline/step-cost", async (original) => ({
  ...await original<typeof import("../../pipeline/step-cost")>(),
  readRunCostSeed: async () => ({ totalUsd: 0.25, counted: new Map() }),
}));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../pipeline/executor", () => ({ executeStep: (...a: unknown[]) => m.executeStep(...a) }));
vi.mock("../../../services/ai-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/ai-client")>();
  return { ...actual, getTenantAIConfig: vi.fn().mockResolvedValue({ provider: "ANTHROPIC", model: "m" }), chatCompletion: vi.fn() };
});
vi.mock("../../../services/provider-chain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/provider-chain")>();
  return { ...actual, listTenantProviderLinks: vi.fn().mockResolvedValue([{ provider: "OPENAI" }]) };
});
vi.mock("../../../config/env", () => ({ env: { NODE_ENV: "development", OFFLINE_MODE: false } }));

import { runRouter } from "../router";
import { ownRunStep } from "../own-run-step";

function handler(path: string) {
  const layer = (runRouter as Router as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (q: any, s: any, n: any) => Promise<void>;
}
async function call(path: string, id: string, tenantId: string) {
  let err: any;
  const res: any = { json: vi.fn() };
  await handler(path)({ params: { id }, auth: { tenantId, userId: "u-1" } }, res, (e?: any) => { err = e; });
  return { err, res };
}

const stepOf = (id: string, tenantId: string, status = "FAILED"): StepRow => ({
  id, runId: `run-${id}`, name: "Send", stepIndex: 0, status, input: {}, completedAt: new Date(), transcript: null,
  run: { status: "FAILED", pipeline: { steps: [{ name: "Send", agentRole: "operator", order: 0 }], company: { tenantId } } },
});

beforeEach(() => {
  vi.clearAllMocks();
  m.rows = [stepOf("rs-a", "tenant-a"), stepOf("rs-b", "tenant-b")];
  m.findUniqueWheres = [];
  m.findFirstWheres = [];
  m.handoffFindFirst.mockResolvedValue(null);
  m.stepUpdate.mockResolvedValue({});
  m.stepUpdateMany.mockResolvedValue({ count: 1 });
  m.activityCreate.mockResolvedValue({});
  m.executeStep.mockResolvedValue({ stepId: "x", status: "COMPLETED" });
});

describe("ownRunStep", () => {
  it("is the run -> pipeline -> company -> tenantId hop", () => {
    expect(ownRunStep("t-1")).toEqual({ run: { pipeline: { company: { tenantId: "t-1" } } } });
  });
});

describe.each([["/steps/:id/rollback"], ["/steps/:id/rerun"]])("POST /runs%s", (path) => {
  it("another tenant's step id -> 404 (same as a missing id), nothing written, nothing executed", async () => {
    const { err } = await call(path, "rs-b", "tenant-a");
    expect(err).toMatchObject({ statusCode: 404 });
    const missing = await call(path, "rs-does-not-exist", "tenant-a");
    expect(missing.err).toMatchObject({ statusCode: 404, message: err.message });
    expect(m.stepUpdate).not.toHaveBeenCalled();
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
    expect(m.activityCreate).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
  });

  it("the read itself carries the acting tenant (the foreign row is never returned to the handler)", async () => {
    await call(path, "rs-b", "tenant-a");
    expect(m.findUniqueWheres[0]).toEqual({ id: "rs-b", run: { pipeline: { company: { tenantId: "tenant-a" } } } });
  });

  it("the owning tenant's own step still works", async () => {
    const { err } = await call(path, "rs-a", "tenant-a");
    expect(err).toBeUndefined();
    if (path.endsWith("/rerun")) expect(m.executeStep.mock.calls[0][5].budget.spentUsd).toBe(0.25);
    if (path.endsWith("/rerun")) {
      // every write of the rerun (take and put back) and its reads of later attempts carry the tenant
      expect(m.stepUpdateMany).toHaveBeenCalledTimes(2);
      for (const [q] of m.stepUpdateMany.mock.calls) expect(q.where).toMatchObject({ id: "rs-a", ...ownRunStep("tenant-a") });
      expect(m.findFirstWheres).toHaveLength(3);
      for (const where of m.findFirstWheres) expect(where).toMatchObject({ runId: "run-rs-a", ...ownRunStep("tenant-a") });
    } else expect(m.stepUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "rs-a" } }));
    expect(m.activityCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ tenantId: "tenant-a", resourceId: "rs-a" }) }),
    );
  });
});
