/**
 * YENI-49 r2: the worker id (owner_worker_id) is internal; no endpoint that returns a run row may carry it.
 * Covers the shared helper, GET /dashboard/runs and GET /pipelines/:id.
 */
import { describe, it, expect, vi } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const RUN = { id: "r1", status: "RUNNING", ownerWorkerId: "host-123-abcdef", heartbeatAt: new Date() };
const h = vi.hoisted(() => ({ run: null as any }));
vi.mock("../../../lib/db", () => {
  const tx = { run: { findMany: async () => [{ ...h.run }], count: async () => 1 } };
  return {
    prisma: { pipeline: { findUnique: async () => ({ id: "p1", company: { id: "c1", tenantId: "t1", name: "C" }, runs: [{ ...h.run }] }) } },
    tenantTx: async (fn: (t: unknown) => unknown) => fn(tx),
  };
});
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn(), registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../../lib/queue", () => ({
  runQueue: { getJobSchedulers: vi.fn().mockResolvedValue([]) },
  scheduleQueue: { getJobSchedulers: vi.fn().mockResolvedValue([]) },
}));
vi.mock("../../billing/metering", () => ({ claimQuota: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({ default: class {} }));
vi.mock("../../../config/env", () => ({ env: { CLAUDE_MODEL: "claude-x" } }));
vi.mock("../../../services/ai-client", () => ({ getTenantAIConfig: vi.fn() }));
vi.mock("../../../lib/modelPricing", () => ({ estimatePipelineCostUsd: vi.fn() }));

import { toPublicRun } from "../public-run";
import { dashboardRouter } from "../../dashboard/router";
import { pipelineRouter } from "../../pipeline/router";

function handler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void>;
}
async function call(router: Router, path: string, req: any = {}) {
  const res: any = { body: undefined, status() { return this; }, json(p: unknown) { this.body = p; return this; } };
  let err: unknown;
  await handler(router, "get", path)({ auth: { tenantId: "t1" }, params: { id: "p1" }, query: {}, ...req }, res, (e?: unknown) => { err = e; });
  expect(err).toBeUndefined();
  return res.body;
}

describe("worker id never leaves the API", () => {
  it("toPublicRun drops ownerWorkerId and keeps the rest", () => {
    expect(toPublicRun(RUN)).toEqual({ id: "r1", status: "RUNNING", heartbeatAt: RUN.heartbeatAt });
  });
  it("GET /dashboard/runs: no ownerWorkerId in any row", async () => {
    h.run = RUN;
    const body = await call(dashboardRouter, "/runs");
    expect(body.runs).toHaveLength(1);
    for (const r of body.runs) expect(r).not.toHaveProperty("ownerWorkerId");
  });
  it("GET /pipelines/:id: no ownerWorkerId in the embedded runs", async () => {
    h.run = RUN;
    const body = await call(pipelineRouter, "/:id");
    expect(body.runs).toHaveLength(1);
    for (const r of body.runs) expect(r).not.toHaveProperty("ownerWorkerId");
  });
});
