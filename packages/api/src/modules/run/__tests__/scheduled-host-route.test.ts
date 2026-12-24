/**
 * BRA-515 OTO-06 — GET /runs/:id wiring of the verified executor projection.
 * The projection itself is proven against PostgreSQL in scheduled-host.db.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Router } from "express";
import { Prisma } from "@prisma/client";

const verifiedHost = vi.hoisted(() => vi.fn());
const executorSettlement = vi.hoisted(() => vi.fn());
const computerLocation = vi.hoisted(() => vi.fn());
vi.mock("../scheduled-host", () => ({
  scheduledHostEnabled: () => process.env.EXECUTOR_CONTRACT === "true",
  verifiedHost: (...a: unknown[]) => verifiedHost(...a),
  executorSettlement: (...a: unknown[]) => executorSettlement(...a),
}));
vi.mock("../execution-assignment", async (o) => ({
  ...(await o<typeof import("../execution-assignment")>()),
  computerLocation: (...a: unknown[]) => computerLocation(...a),
}));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../../lib/redis", () => ({ redis: {} }));
const runFindUnique = vi.hoisted(() => vi.fn());
const activity = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: { activityLog: { findMany: activity }, run: { findUnique: (...a: unknown[]) => runFindUnique(...a) } },
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../services/ai-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../services/ai-client")>()),
  chatCompletion: vi.fn(),
}));
vi.mock("../../../services/provider-chain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../services/provider-chain")>()),
  listTenantProviderLinks: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../services/takeover-config", () => ({ assertKeylessLocalBaseUrl: vi.fn() }));
vi.mock("../handoff.service", () => ({
  createHandoff: vi.fn(),
  claimHandoff: vi.fn(),
  cancelOpenHandoffForRun: vi.fn(),
  HandoffClaimError: class HandoffClaimError extends Error {},
}));
vi.mock("../../../config/env", () => ({
  env: { NODE_ENV: "development", OFFLINE_MODE: false, CLAUDE_MODEL: "claude-sonnet-4-5" },
}));

import { runRouter } from "../router";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void> | void;
}

async function invoke(req: any) {
  const res: any = {
    set: vi.fn(),
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  let nextErr: any;
  await handler(
    { auth: { tenantId: "tenant-1", userId: "user-1", role: "admin" }, params: { id: "run-1" }, body: {}, query: {}, ...req },
    res,
    (err?: any) => { nextErr = err; },
  );
  return { res, nextErr };
}

const handler = getHandler(runRouter, "get", "/:id");

function row() {
  const r: Record<string, unknown> = {};
  for (const k of Object.values(Prisma.RunScalarFieldEnum)) r[k] = null;
  const company: Record<string, unknown> = {};
  for (const k of Object.values(Prisma.CompanyScalarFieldEnum)) company[k] = null;
  company.tenantId = "tenant-1";
  return { ...r, id: "run-1", status: "RUNNING", trigger: "schedule",
    steps: [{ id: "s1", stepIndex: 0, status: "RUNNING", startedAt: new Date(), toolCalls: [] }],
    approvals: [], pipeline: { id: "pipe-1", company } };
}

beforeEach(() => {
  vi.clearAllMocks();
  executorSettlement.mockResolvedValue(null);
  runFindUnique.mockResolvedValue(row());
});
afterEach(() => vi.unstubAllEnvs());

describe("OTO-06 verified executor on GET /runs/:id", () => {
  it("contract OFF: keeps the earlier computerLocation path, adds nothing", async () => {
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    computerLocation.mockResolvedValue(null);
    const { res } = await invoke({});
    expect(res.body.executionHost).toBe("unknown");
    expect(computerLocation).toHaveBeenCalled();
    expect(verifiedHost).not.toHaveBeenCalled();
    expect(res.body).not.toHaveProperty("executorState");
    expect(res.body).not.toHaveProperty("executorSettlement");
  });

  it("contract ON: only the verified executor projection decides the host", async () => {
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    computerLocation.mockResolvedValue({ executionHost: "computer" });
    verifiedHost.mockResolvedValue({ executionHost: "unknown", executorState: "offline" });
    const { res } = await invoke({});
    expect(computerLocation).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ executionHost: "unknown", executorState: "offline" });
    expect(res.set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  });

  it("unsettled effect is returned as not verified, with no-store", async () => {
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    runFindUnique.mockResolvedValue({ ...row(), status: "COMPLETED" });
    const settlement = { executorSettlement: { steps: [{ stepId: "s1", attempt: "x", status: "unknown" }], successVerified: false } };
    executorSettlement.mockResolvedValue(settlement);
    const { res } = await invoke({});
    expect(executorSettlement).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), expect.objectContaining({ id: "run-1", status: "COMPLETED" }));
    expect(res.body.executorSettlement).toEqual(settlement.executorSettlement);
    expect(res.set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  });
});
