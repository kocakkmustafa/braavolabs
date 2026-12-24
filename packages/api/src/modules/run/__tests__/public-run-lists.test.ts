/**
 * The two lists that answer whole run rows (GET /pipelines/:id and GET /dashboard/runs) carry the
 * same run columns as GET /runs/:id: everything except INTERNAL_RUN_COLUMNS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const db = vi.hoisted(() => ({ pipeline: { findUnique: vi.fn() }, run: { findMany: vi.fn(), count: vi.fn() }, runStep: { findMany: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: db, tenantTx: (action: (tx: typeof db) => unknown) => action(db) }));
const redis = vi.hoisted(() => ({ status: "ready", mget: vi.fn() }));
vi.mock("../../../lib/redis", () => ({ redis }));
const pass = vi.hoisted(() => (_req: unknown, _res: unknown, next: () => void) => next());
vi.mock("../../../middleware/auth", () => ({ authMiddleware: pass }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => pass }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn(), registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../../lib/queue", () => ({ scheduleQueue: { getJobSchedulers: vi.fn() } }));
vi.mock("../../../config/env", () => ({ env: { NODE_ENV: "development", CLAUDE_MODEL: "claude-x" } }));

import { dashboardRouter } from "../../dashboard/router";
import { pipelineRouter } from "../../pipeline/router";
import { INTERNAL_RUN_COLUMNS } from "../public-run";

const columns = Object.values(Prisma.RunScalarFieldEnum);
const answered = columns.filter(c => !(INTERNAL_RUN_COLUMNS as readonly string[]).includes(c));
const row = () => Object.fromEntries(columns.map(c => [c, `value of ${c}`]));

const set = vi.fn();
async function get(router: Router, path: string) {
  type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: { handle: (...a: unknown[]) => unknown }[] } };
  const layer = (router as unknown as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods.get);
  const json = vi.fn(), next = vi.fn();
  set.mockClear();
  await layer!.route!.stack.at(-1)!.handle(
    { auth: { tenantId: "t", userId: "u", role: "MEMBER" }, params: { id: "p" }, query: {} }, { json, set }, next);
  expect(next).not.toHaveBeenCalled();
  return json.mock.calls[0]![0] as { runs: Record<string, unknown>[] };
}

describe("run lists hold the internal columns back", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("GET /pipelines/:id", async () => {
    db.pipeline.findUnique.mockResolvedValue({ id: "p", company: { tenantId: "t", config: {} }, runs: [row(), row()] });
    const { runs } = await get(pipelineRouter, "/:id");
    expect(runs.map(r => Object.keys(r).sort())).toEqual([[...answered].sort(), [...answered].sort()]);
  });

  it("GET /dashboard/runs, with its relations as before", async () => {
    db.run.findMany.mockResolvedValue([{ ...row(), pipeline: { id: "p" }, _count: { steps: 2 } }]);
    db.run.count.mockResolvedValue(1);
    const { runs } = await get(dashboardRouter, "/runs");
    expect(Object.keys(runs[0]!).sort()).toEqual([...answered, "_count", "pipeline"].sort());
  });

  // MOB-04: the phone's home and workflow lists read this route.
  it("GET /dashboard/runs names the place of work of its RUNNING rows, only while the switch is on", async () => {
    const plain = (id: string, status: string) => ({ ...row(), id, status, pipeline: { id: "p" }, _count: { steps: 1 } });
    db.run.findMany.mockResolvedValue([plain("a", "RUNNING"), plain("b", "RUNNING"), plain("c", "COMPLETED")]);
    db.run.count.mockResolvedValue(3);
    db.runStep.findMany.mockResolvedValue(["a", "b"].map(id => (
      { id: "step-" + id, runId: id, status: "RUNNING", startedAt: new Date(5000), run: { ownerUserId: "somebody" } })));
    redis.mget.mockResolvedValue([String(Date.now()), null]);

    expect((await get(dashboardRouter, "/runs")).runs.some(r => "executionHost" in r)).toBe(false);
    expect(db.runStep.findMany).not.toHaveBeenCalled();
    expect(redis.mget).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();

    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    const answer = await get(dashboardRouter, "/runs");
    expect(answer.runs.map(r => r.executionHost)).toEqual(["server", "unknown", undefined]);
    expect(answer.runs[2]).not.toHaveProperty("executionHost");
    expect(JSON.stringify(answer)).not.toContain("somebody");
    expect(set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
    expect(db.runStep.findMany.mock.calls[0]![0].where.run).toEqual({ pipeline: { company: { tenantId: "t" } } });
  });
});
