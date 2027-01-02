/** EKP-08: POST /runs/steps/:id/rerun must keep the ordered reviewers with the gate OFF. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const m = vi.hoisted(() => ({
  seedCost: vi.fn(), stepFindUnique: vi.fn(), cancelHandoff: vi.fn(), stepUpdateMany: vi.fn(), handoffFindFirst: vi.fn(), activityCreate: vi.fn(), executeStep: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    runStep: { count: async () => 0, findUnique: (...a: unknown[]) => m.stepFindUnique(...a), findFirst: async () => null, updateMany: (...a: unknown[]) => m.stepUpdateMany(...a) },
    handoffLedger: { findFirst: (...a: unknown[]) => m.handoffFindFirst(...a) },
    activityLog: { create: (...a: unknown[]) => m.activityCreate(...a) },
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../pipeline/step-cost", async (original) => ({
  ...await original<typeof import("../../pipeline/step-cost")>(), readRunCostSeed: m.seedCost,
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
vi.mock("../handoff.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../handoff.service")>();
  return { ...actual, cancelOpenHandoffForRun: (...a: unknown[]) => m.cancelHandoff(...a) };
});
vi.mock("../../../config/env", () => ({ env: { NODE_ENV: "development", OFFLINE_MODE: false } }));

import { runRouter } from "../router";

function handler() {
  const layer = (runRouter as Router as any).stack.find((l: any) => l.route?.path === "/steps/:id/rerun" && l.route.methods.post);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (q: any, s: any, n: any) => Promise<void>;
}
async function rerun() {
  let err: any; const res: any = { json: vi.fn() };
  await handler()({ params: { id: "rs-1" }, auth: { tenantId: "t-1", userId: "u-1" } }, res, (e?: any) => { err = e; });
  return { err, res };
}

const SAFE = { name: "Gönder", agentRole: "operator", order: 0, config: { planned: true, risk: "low", needsApproval: false } };
const RISKY = { name: "Gönder", agentRole: "operator", order: 1, config: { planned: true, risk: "high", needsApproval: true } };

function seed(stepName: string, stepIndex: number, steps: unknown[], runStatus = "RUNNING") {
  m.stepFindUnique.mockResolvedValue({
    id: "rs-1", runId: "run-1", name: stepName, stepIndex, status: "FAILED", input: {}, completedAt: new Date(),
    run: { status: runStatus, pipeline: { steps, company: { tenantId: "t-1" } } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.seedCost.mockResolvedValue({ totalUsd: 0, counted: new Map() });
  m.handoffFindFirst.mockResolvedValue(null);
  m.stepUpdateMany.mockResolvedValue({ count: 1 });
  m.activityCreate.mockResolvedValue({});
  m.executeStep.mockResolvedValue({ stepId: "", status: "INTERRUPTED" });
});
afterEach(() => vi.unstubAllEnvs());

describe("EKP-08 rerun keeps ordered review with STEP_APPROVAL_GATE OFF", () => {
  const ORDERED = { name: "Gönder", agentRole: "operator", order: 1, config: { orderedApprovers: ["u-2"] } };
  it("carries the ordered config by exact identity, never the loose name match", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "false");
    seed("Gönder", 1, [SAFE, ORDERED]);
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(m.executeStep).toHaveBeenCalledTimes(1);
    expect(m.executeStep.mock.calls[0][1]).toMatchObject({ agentRole: "operator", config: { orderedApprovers: ["u-2"] } });
  });
  it("refuses an unresolved identity instead of falling back to a loose match", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "false");
    seed("Başka", 1, [SAFE, ORDERED]);
    const { err } = await rerun();
    expect(err?.statusCode ?? err?.status).toBe(409);
    expect(m.executeStep).not.toHaveBeenCalled();
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
  });
  it("carries the config of an ordinary step of an ordered pipeline with ORDERED_REVIEW_GATE ON", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "false");
    vi.stubEnv("ORDERED_REVIEW_GATE", "true");
    seed("Gönder", 0, [SAFE, ORDERED]);
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(m.executeStep.mock.calls[0][1].config).toEqual(SAFE.config);
  });
  it("keeps pipelines without ordered review on the legacy prompt with ORDERED_REVIEW_GATE ON", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "false");
    vi.stubEnv("ORDERED_REVIEW_GATE", "true");
    seed("Gönder", 0, [SAFE, RISKY]);
    await rerun();
    expect(m.executeStep.mock.calls[0][1].config).toBeUndefined();
  });
  it("leaves other steps of an ordered pipeline on the legacy prompt (no config) with both flags OFF", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "false");
    vi.stubEnv("ORDERED_REVIEW_GATE", undefined);
    seed("Gönder", 0, [SAFE, ORDERED]);
    await rerun();
    expect(m.executeStep.mock.calls[0][1].config).toBeUndefined();
  });
  it("pipelines without ordered review keep the loose gate-OFF match (no 409 on unresolved identity)", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "false");
    seed("Başka", 1, [SAFE, { ...RISKY, agentRole: "reviewer" }]);
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(m.executeStep.mock.calls[0][1]).toMatchObject({ agentRole: "reviewer" });
    expect(m.executeStep.mock.calls[0][1].config).toBeUndefined();
  });
  it("pipelines without ordered review keep the unchanged gate-OFF behaviour", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "false");
    seed("Gönder", 1, [SAFE, RISKY]);
    await rerun();
    expect(m.executeStep.mock.calls[0][1]).toMatchObject({ agentRole: "operator" });
    expect(m.executeStep.mock.calls[0][1].config).toBeUndefined();
  });
});
