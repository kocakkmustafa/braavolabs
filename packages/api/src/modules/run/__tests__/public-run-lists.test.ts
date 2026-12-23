/**
 * The two lists that answer whole run rows (GET /pipelines/:id and GET /dashboard/runs) carry the
 * same run columns as GET /runs/:id: everything except INTERNAL_RUN_COLUMNS.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const db = vi.hoisted(() => ({ pipeline: { findUnique: vi.fn() }, run: { findMany: vi.fn(), count: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: db, tenantTx: (action: (tx: typeof db) => unknown) => action(db) }));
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

async function get(router: Router, path: string) {
  type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: { handle: (...a: unknown[]) => unknown }[] } };
  const layer = (router as unknown as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods.get);
  const json = vi.fn(), next = vi.fn();
  await layer!.route!.stack.at(-1)!.handle(
    { auth: { tenantId: "t", userId: "u", role: "MEMBER" }, params: { id: "p" }, query: {} }, { json }, next);
  expect(next).not.toHaveBeenCalled();
  return json.mock.calls[0]![0] as { runs: Record<string, unknown>[] };
}

describe("run lists hold the internal columns back", () => {
  beforeEach(() => vi.clearAllMocks());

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
});
