/**
 * BRA-555: the failure exit and the cut exit of a step each write the cost the step already paid to its row (`writeStepCostFloor`).
 * The live tail (`createStepCostTail`) also writes the row after every paid turn, which hides a broken exit write: the other tests stay
 * green when the exit write is removed. Here the live tail is switched OFF (inert), so the row can only carry the figure when the exit
 * itself writes it. Real Postgres; only the agent loop is scripted.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient, RunStep } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../modules/pipeline/step-cost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/pipeline/step-cost")>();
  return { ...actual, createStepCostTail: () => ({ schedule: () => undefined, drain: async () => undefined, finish: async () => undefined }) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
const maybeOpenAutoHandoff = vi.hoisted(() => vi.fn());
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff }));

const d = hasTestDb ? describe : describe.skip;
type LoopParams = { govContext: { onPaid?: (d: number) => void } };

d("BRA-555: the exit writes of a step carry its paid cost without the live tail", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  let executeStep: typeof import("../../modules/pipeline/executor").executeStep;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  let ProviderExhaustedError: typeof import("../../services/provider-chain").ProviderExhaustedError;
  let HandoffInterrupt: typeof import("../../modules/agent/claude").HandoffInterrupt;
  const STEP = { name: "work", agentRole: "worker", order: 0 };
  const step = async (runId: string) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}));
  };
  const rowOf = async (runId: string) => (await db.runStep.findMany({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } }))[0];
  const newRun = async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 5 } });
    return runId;
  };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "exit555");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ ProviderExhaustedError } = await import("../../services/provider-chain"));
    ({ HandoffInterrupt, ApprovalPauseInterrupt } = await import("../../modules/agent/claude"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => {
    loopMock.mockReset();
    maybeOpenAutoHandoff.mockClear();
    vi.stubEnv("EXACT_ACTION_APPROVAL", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("failure exit: three paid turns then an error -> the FAILED row carries 0.3 (written by the exit)", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { for (const a of [0.1, 0.1, 0.1]) p.govContext.onPaid?.(a); throw new Error("all providers failed"); });
    const r = await step(runId);
    expect(r.status).toBe("FAILED");
    const row = await rowOf(runId);
    expect(row.status).toBe("FAILED");
    expect(Number(row.costUsd ?? 0)).toBeCloseTo(0.3, 6);
  });

  it("cut exit (no re-park): a handoff cut after a paid turn -> the PENDING row carries 0.2 (written by the exit)", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.2); throw new HandoffInterrupt(runId, "PAUSED", null, 0.2); });
    const r = await step(runId);
    expect(r.status).toBe("INTERRUPTED");
    const row = await rowOf(runId);
    expect(row.status).toBe("PENDING");
    expect(Number(row.costUsd ?? 0)).toBeCloseTo(0.2, 6);
  });

  const exhausted = () => new ProviderExhaustedError("FAILOVER", 429, "OPENAI", "test", new Error("quota"));

  it("BRA-360: an eligible failure still triggers handoff while the worker owns the step", async () => {
    const runId = await newRun();
    const failure = exhausted();
    loopMock.mockRejectedValueOnce(failure);
    expect((await step(runId)).status).toBe("FAILED");
    expect(maybeOpenAutoHandoff).toHaveBeenCalledWith(runId, failure);
  });

  for (const status of ["COMPLETED", "RUNNING"] as const) {
    it.each(["failure", "cut", "success", "approval pause"])(
      `BRA-360: stale %s leaves the other worker's ${status} row intact and stands down`,
      async (exit) => {
        if (exit === "approval pause") vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
        const runId = await newRun();
        let winner: RunStep | undefined;
        loopMock.mockImplementationOnce(async (p: LoopParams) => {
          // Change only one ownership condition at a time. Keep the cost below this
          // worker's spend so even a stray raise-only write would be visible.
          const row = await rowOf(runId);
          winner = await db.runStep.update({
            where: { id: row.id, run: { tenantId: seed.tenantId } },
            data: {
              status, reasoning: "New owner", output: { content: "New result" }, costUsd: 0.1,
              ...(status === "COMPLETED" ? { completedAt: new Date() } : { startedAt: new Date(row.startedAt!.getTime() + 1) }),
            },
          });
          p.govContext.onPaid?.(0.4);
          if (exit === "failure") throw exhausted();
          if (exit === "cut") throw new HandoffInterrupt(runId, "PAUSED", null, 0.4);
          if (exit === "approval pause") throw new ApprovalPauseInterrupt(runId, [randomUUID()], 0.4);
          return { finalContent: "Stale", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.4, totalToolCalls: 0 };
        });

        const result = await step(runId);
        expect(winner).toBeDefined();
        expect.soft(await rowOf(runId)).toEqual(winner);
        expect.soft(maybeOpenAutoHandoff).not.toHaveBeenCalled();
        expect(result).toMatchObject({ status: "INTERRUPTED", lostOwnership: true, costUsd: 0.4 });
        const evidence = await db.activityLog.findMany({
          where: { tenantId: seed.tenantId, resourceId: winner!.id, action: "run_step.lost_claim" },
        });
        expect(evidence.map((entry) => entry.details)).toEqual([expect.objectContaining({ runId, observedLegUsd: 0.4 })]);
      },
    );
  }
});
