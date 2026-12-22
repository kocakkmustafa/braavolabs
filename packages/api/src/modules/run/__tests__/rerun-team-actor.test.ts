/**
 * MAL-11 b: POST /runs/steps/:id/rerun dispatches under a team model policy
 * only as the run's server-recorded owner (runs.owner_user_id), never as the
 * requester or a body field, rechecked per model call. Ownerless runs stay
 * refused; an unset policy reads and binds nothing. Real team-model-policy,
 * mocked rows, handler driven directly (no network, no provider).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const m = vi.hoisted(() => ({
  seedCost: vi.fn(), stepFindUnique: vi.fn(), stepUpdateMany: vi.fn(), handoffFindFirst: vi.fn(), activityCreate: vi.fn(),
  executeStep: vi.fn(), runFindFirst: vi.fn(), userFindFirst: vi.fn(), memberFindFirst: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    runStep: { findUnique: (...a: unknown[]) => m.stepFindUnique(...a), findFirst: async () => null, updateMany: (...a: unknown[]) => m.stepUpdateMany(...a) },
    handoffLedger: { findFirst: (...a: unknown[]) => m.handoffFindFirst(...a) },
    activityLog: { create: (...a: unknown[]) => m.activityCreate(...a) },
    run: { findFirst: (...a: unknown[]) => m.runFindFirst(...a) },
    user: { findFirst: (...a: unknown[]) => m.userFindFirst(...a) },
    companyMember: { findFirst: (...a: unknown[]) => m.memberFindFirst(...a) },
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
vi.mock("../handoff.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../handoff.service")>(), cancelOpenHandoffForRun: vi.fn(),
}));
vi.mock("../../../config/env", () => ({ env: { NODE_ENV: "development", OFFLINE_MODE: false } }));

import { runRouter } from "../router";
import { teamDispatch } from "../../../services/team-model-policy";

const TEAM = { tenantId: "t-1", companyId: "c-1" };
const MODEL = { provider: "CEREBRAS" as const, model: "gpt-oss-120b", apiKey: "" };
const policy = (allowed = [MODEL]) => JSON.stringify([{ ...TEAM, allowed: allowed.map(({ provider, model }) => ({ provider, model })), maxEffort: "medium" }]);

function handler() {
  const layer = (runRouter as Router as any).stack.find((l: any) => l.route?.path === "/steps/:id/rerun" && l.route.methods.post);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (q: any, s: any, n: any) => Promise<void>;
}
async function rerun(body: unknown = {}, userId = "owner") {
  let err: any; const res: any = { json: vi.fn() };
  await handler()({ params: { id: "rs-1" }, body, auth: { tenantId: "t-1", userId, role: "ADMIN" } }, res, (e?: any) => { err = e; });
  return { err, res };
}

// The step's model calls, as executeStep makes them: one decision, one attempt per call.
const outcomes: unknown[] = [];
async function dispatchTwice() {
  try {
    const authorize = teamDispatch(TEAM.tenantId, TEAM);
    outcomes.push(authorize ? await authorize(MODEL, "high") : "unchanged");
    outcomes.push(authorize ? await authorize(MODEL, "high") : "unchanged");
  } catch (e) { outcomes.push((e as Error).message); }
  return { stepId: "rs-1", status: "COMPLETED" };
}

beforeEach(() => {
  vi.clearAllMocks();
  outcomes.length = 0;
  m.stepFindUnique.mockResolvedValue({
    id: "rs-1", runId: "run-1", name: "s", stepIndex: 0, status: "FAILED", input: {}, completedAt: new Date(),
    run: { status: "FAILED", budgetUsd: null, pipeline: { steps: [{ name: "s", agentRole: "operator", order: 0 }], company: { tenantId: "t-1" } } },
  });
  m.seedCost.mockResolvedValue({ totalUsd: 0, counted: new Map() });
  m.handoffFindFirst.mockResolvedValue(null);
  m.stepUpdateMany.mockResolvedValue({ count: 1 });
  m.activityCreate.mockResolvedValue({});
  m.executeStep.mockImplementation(dispatchTwice);
  m.runFindFirst.mockImplementation(async (q: any) => q.where.ownerUserId === undefined || q.where.ownerUserId === "owner"
    ? { id: "run-1", ownerUserId: "owner", tenantId: "t-1", pipeline: { companyId: "c-1", company: { tenantId: "t-1" } } } : null);
  m.userFindFirst.mockResolvedValue({ role: "ADMIN" });
  m.memberFindFirst.mockResolvedValue({ user: { role: "ADMIN" } });
});
afterEach(() => vi.unstubAllEnvs());

describe("MAL-11 b rerun binds the run owner", () => {
  it("dispatches as the server-recorded owner, never a body field, rechecked per call", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", policy());
    const { err } = await rerun({ ownerUserId: "someone", userId: "someone" });
    expect(err).toBeUndefined();
    expect(outcomes).toEqual(["medium", "medium"]);
    // The owner lookup is narrowed to the requester's tenant; the actor is the row's owner.
    expect(m.runFindFirst.mock.calls[0][0].where).toMatchObject({ id: "run-1", pipeline: { company: { tenantId: "t-1" } } });
    const members = m.memberFindFirst.mock.calls.map(c => c[0].where.userId);
    expect(members).toEqual(["owner", "owner"]);
    // Ownership is rechecked on every attempt.
    expect(m.runFindFirst.mock.calls.filter(c => c[0].where.ownerUserId === "owner")).toHaveLength(2);
  });

  it("refuses a rerun requested by anyone but the owner, even an admin, and a run outside the requester's tenant", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", policy());
    await rerun({}, "other-admin");
    expect(outcomes).toEqual(["Team model policy denied dispatch"]);
    expect(m.memberFindFirst).not.toHaveBeenCalled();
    outcomes.length = 0;
    m.runFindFirst.mockResolvedValue(null); // the owner lookup is narrowed to the requester's tenant
    await rerun();
    expect(outcomes).toEqual(["Team model policy denied dispatch"]);
  });

  it("does not read the run when the policy has no rule for the tenant", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: "t-other", companyId: "c-1", allowed: [{ provider: MODEL.provider, model: MODEL.model }] }]));
    await rerun();
    expect(outcomes).toEqual(["unchanged", "unchanged"]);
    expect(m.runFindFirst).not.toHaveBeenCalled();
  });

  it("refuses the second call once the owner loses membership mid-step", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", policy());
    m.memberFindFirst.mockResolvedValueOnce({ user: { role: "ADMIN" } }).mockResolvedValueOnce(null);
    await rerun();
    expect(outcomes).toEqual(["medium", "Team model policy denied dispatch"]);
  });

  it("refuses an ownerless run and a disallowed model under a policy", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", policy());
    m.runFindFirst.mockResolvedValue({ id: "run-1", ownerUserId: null, tenantId: "t-1", pipeline: { companyId: "c-1", company: { tenantId: "t-1" } } });
    await rerun();
    expect(outcomes).toEqual(["Team model policy denied dispatch"]);
    expect(m.memberFindFirst).not.toHaveBeenCalled();

    outcomes.length = 0;
    vi.stubEnv("TEAM_MODEL_POLICIES", policy([{ ...MODEL, model: "other" }]));
    m.runFindFirst.mockImplementation(async () => ({ id: "run-1", ownerUserId: "owner", tenantId: "t-1", pipeline: { companyId: "c-1", company: { tenantId: "t-1" } } }));
    await rerun();
    expect(outcomes).toEqual(["Team model policy denied dispatch"]);
  });

  it("reads and binds nothing when no policy is configured", async () => {
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(outcomes).toEqual(["unchanged", "unchanged"]);
    expect(m.runFindFirst).not.toHaveBeenCalled();
    expect(m.userFindFirst).not.toHaveBeenCalled();
  });
});
