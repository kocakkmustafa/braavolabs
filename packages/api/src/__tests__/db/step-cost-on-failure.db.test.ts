/**
 * BRA-335 PR-1 (M2, M3, M4): the cost a step ALREADY PAID is written to the step row and reported to the run total when the step FAILS,
 * is CUT (pause / cancel / handoff, no re-park), or switches model; the success paths are untouched (no double counting).
 * Real Postgres; only the agent loop is scripted: the fake loop reports its paid amounts through `govContext.onPaid`, like the real one.
 * "Reported" = the `costUsd` the step returns, which is what the runner adds to the run total in the same pass.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const d = hasTestDb ? describe : describe.skip;
type LoopParams = { model?: string; govContext: { onPaid?: (d: number) => void; runStepId: string } };
const paid = (p: LoopParams, ...amounts: number[]) => { for (const a of amounts) p.govContext.onPaid?.(a); };
const okResult = (extra: Record<string, unknown>) => ({ finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0, ...extra });

d("BRA-335 PR-1: paid cost survives a failed, cut or model-switching step", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  let executeStep: typeof import("../../modules/pipeline/executor").executeStep;
  let HandoffInterrupt: typeof import("../../modules/agent/claude").HandoffInterrupt;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  const STEP = { name: "work", agentRole: "worker", order: 0 };
  const step = async (runId: string) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}));
  };
  const rowsOf = (runId: string) => db.runStep.findMany({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
  const costOnRow = async (runId: string) => Number((await rowsOf(runId))[0].costUsd ?? 0);
  const newRun = async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 5 } });
    return runId;
  };
  const setAgent = (data: Record<string, unknown>) => db.agent.update({ where: { id: agentId }, data: { modelMode: "DIRECT", modelModeConfig: Prisma.DbNull, model: "claude-sonnet-5-5", ...data } as never });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "cost335");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ HandoffInterrupt, ApprovalPauseInterrupt } = await import("../../modules/agent/claude"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    loopMock.mockReset();
    delete process.env.EXACT_ACTION_APPROVAL;
    await setAgent({});
  });

  // ── M2: the failure and cut exits ──
  it("K2: three paid turns, then the provider chain is exhausted -> the step row and the reported cost are both exactly the three turns", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { paid(p, 0.1, 0.1, 0.1); throw new Error("all providers failed"); });
    const r = await step(runId);
    expect(r.status).toBe("FAILED");
    expect(r.costUsd).toBeCloseTo(0.3, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.3, 6);
  });

  it("K4: CASCADE, the cheap attempt succeeded (0.05) and the strong one dies on its 2nd turn (0.04) -> the row and the reported cost keep BOTH", async () => {
    await setAgent({ model: "claude-sonnet-5-5", modelMode: "CASCADE", modelModeConfig: { cheapModel: "cheap-x" } });
    const runId = await newRun();
    loopMock.mockImplementation(async (p: LoopParams) => {
      if (p.model === "cheap-x") { paid(p, 0.05); return okResult({ finalContent: "I cannot answer that.", model: "cheap-x", provider: "ANTHROPIC", totalCostUsd: 0.05 }); }
      paid(p, 0.02, 0.02);
      throw new Error("strong attempt failed");
    });
    const r = await step(runId);
    expect(loopMock).toHaveBeenCalledTimes(2);
    expect(r.status).toBe("FAILED");
    expect(r.costUsd).toBeCloseTo(0.09, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.09, 6);
  });

  it("K5: COMPARE, candidate 1 finished (0.08) and candidate 2 dies -> candidate 1's cost stays", async () => {
    await setAgent({ modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b"] } });
    const runId = await newRun();
    loopMock.mockImplementation(async (p: LoopParams) => {
      if (p.model === "m-a") { paid(p, 0.08); return okResult({ model: "m-a", provider: "ANTHROPIC", totalCostUsd: 0.08 }); }
      throw new Error("candidate 2 failed");
    });
    const r = await step(runId);
    expect(loopMock).toHaveBeenCalledTimes(2);
    expect(r.status).toBe("FAILED");
    expect(r.costUsd).toBeCloseTo(0.08, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.08, 6);
  });

  it("cut at a turn boundary (pause / cancel / handoff, no re-park): the row and the reported cost are what was paid", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { paid(p, 0.2); throw new HandoffInterrupt(runId, "PAUSED", null, 0.2); });
    const r = await step(runId);
    expect(r.status).toBe("INTERRUPTED");
    expect(r.costUsd).toBeCloseTo(0.2, 9);
    const [row] = await rowsOf(runId);
    expect(row.status).toBe("PENDING");
    expect(Number(row.costUsd ?? 0)).toBeCloseTo(0.2, 6);
  });

  // Today's behaviour, written down on purpose (BRA-335 PR-3 closes it): the amount is now reported and on the row, but the NEXT pass seeds
  // the run total only from COMPLETED rows and approval-marked PENDING rows, so a resumed run total forgets this leg.
  it.todo("PR-3: after /resume the run total still forgets the cut leg (seed = completed rows only)");

  it("failure with nothing paid and nothing carried: the row stays without a cost and the reported cost is 0 (unchanged)", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async () => { throw new Error("no key configured"); });
    const r = await step(runId);
    expect(r.costUsd).toBe(0);
    expect((await rowsOf(runId))[0].costUsd).toBeNull();
  });

  // ── unsafe side ──
  it("a negative or NaN delta never reduces the total: only the real 0.1 counts, on the row and in the report", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { paid(p, -5, Number.NaN, 0.1, -1, Number.POSITIVE_INFINITY); throw new Error("fail"); });
    const r = await step(runId);
    expect(r.costUsd).toBeCloseTo(0.1, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.1, 6);
  });

  // ── M3: success paths do not move ──
  it("M3 success: row, reported cost and event amount are the loop's total once (the notifications are NOT added on top)", async () => {
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { paid(p, 0.1, 0.1); return okResult({ totalCostUsd: 0.2 }); });
    const r = await step(runId);
    expect(r.status).toBe("COMPLETED");
    expect(r.costUsd).toBeCloseTo(0.2, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.2, 6);
  });

  it("M3 CASCADE success: the merged total of both attempts is the row and the report, once", async () => {
    await setAgent({ model: "claude-sonnet-5-5", modelMode: "CASCADE", modelModeConfig: { cheapModel: "cheap-x" } });
    const runId = await newRun();
    loopMock.mockImplementation(async (p: LoopParams) => {
      if (p.model === "cheap-x") { paid(p, 0.01); return okResult({ finalContent: "I cannot answer that.", model: "cheap-x", provider: "ANTHROPIC", totalCostUsd: 0.01 }); }
      paid(p, 0.05);
      return okResult({ model: p.model, provider: "ANTHROPIC", totalCostUsd: 0.05 });
    });
    const r = await step(runId);
    expect(r.status).toBe("COMPLETED");
    expect(r.costUsd).toBeCloseTo(0.06, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.06, 6);
  });

  it("M3 park for approval: row = the loop's costSoFar, reported = costSoFar (the notifications are not added on top)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { paid(p, 0.1, 0.1); throw new ApprovalPauseInterrupt(runId, [randomUUID()], 0.2, []); });
    const r = await step(runId);
    expect(r.status).toBe("INTERRUPTED");
    expect(r.costUsd).toBeCloseTo(0.2, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.2, 6);
  });
});
