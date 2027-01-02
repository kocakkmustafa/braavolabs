/**
 * BRA-P0-03d — POST /runs/steps/:id/rerun kesin kimlik + fail-closed (güvenlik taraması bulgusu).
 * Aynı ada/sıraya sahip iki adım: biri needsApproval, diğeri değil → rerun gevşek eşleşmeyle
 * kapısız config'i seçemez. Handler doğrudan sürülür (sıfır ağ).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

const money = vi.hoisted(() => ({ admit: vi.fn(), cost: vi.fn() }));
vi.mock("../../spend-cap/step-rerun", () => ({ admitStepRerun: money.admit, addRerunCost: money.cost }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const m = vi.hoisted(() => ({
  seedCost: vi.fn(), stepFindUnique: vi.fn(), cancelHandoff: vi.fn(), stepFindFirst: vi.fn(), stepUpdateMany: vi.fn(), handoffFindFirst: vi.fn(), activityCreate: vi.fn(), executeStep: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    runStep: { count: async () => 0, findUnique: (...a: unknown[]) => m.stepFindUnique(...a), findFirst: (...a: unknown[]) => m.stepFindFirst(...a), updateMany: (...a: unknown[]) => m.stepUpdateMany(...a) },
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

const scopeStop = vi.hoisted(() => vi.fn());
vi.mock("../../governance/engine", async (original) => ({
  ...await original<typeof import("../../governance/engine")>(), scopeStopRefusal: scopeStop,
}));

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

const STARTED = new Date("2026-11-30T10:00:00.000Z");
const ENDED = new Date("2026-11-30T10:01:00.000Z");
const CREATED = new Date("2026-11-30T09:59:00.000Z");
const OWN_STEP = { id: "rs-1", run: { pipeline: { company: { tenantId: "t-1" } } } };

/** The row is taken only as it was read, and goes back to exactly that state. */
function expectTakenAndPutBack(label = "") {
  expect(m.stepUpdateMany, label).toHaveBeenCalledTimes(2);
  const resetAt = m.stepUpdateMany.mock.calls[0][0].data.startedAt;
  expect(resetAt).toBeInstanceOf(Date);
  expect(m.stepUpdateMany.mock.calls, label).toEqual([
    [{ where: { ...OWN_STEP, status: "FAILED", startedAt: STARTED, completedAt: ENDED },
      data: { status: "RUNNING", error: null, startedAt: resetAt, completedAt: null } }],
    [{ where: { ...OWN_STEP, status: "RUNNING", startedAt: resetAt },
      data: { status: "FAILED", error: "old error", startedAt: STARTED, completedAt: ENDED } }],
  ]);
}

function seed(stepName: string, stepIndex: number, steps: unknown[], runStatus = "RUNNING", budgetUsd: number | null = null) {
  m.stepFindUnique.mockResolvedValue({
    id: "rs-1", runId: "run-1", name: stepName, stepIndex, status: "FAILED", error: "old error", input: {}, createdAt: CREATED, startedAt: STARTED, completedAt: ENDED,
    run: { status: runStatus, budgetUsd, pipeline: { steps, company: { tenantId: "t-1" } } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  scopeStop.mockResolvedValue(null);
  m.seedCost.mockResolvedValue({ totalUsd: 0, counted: new Map() });
  m.handoffFindFirst.mockResolvedValue(null);
  m.stepFindFirst.mockResolvedValue(null);
  m.stepUpdateMany.mockResolvedValue({ count: 1 });
  m.activityCreate.mockResolvedValue({});
  m.executeStep.mockResolvedValue({ stepId: "", status: "INTERRUPTED" });
});
afterEach(() => vi.unstubAllEnvs());

describe("rerun × global Stop (ONY-05 b)", () => {
  it("refused with 409 before any write, audited without a push", async () => {
    seed("Gönder", 0, [SAFE], "FAILED");
    m.handoffFindFirst.mockResolvedValue({ status: "OPEN" });
    const report = vi.fn().mockResolvedValue(undefined);
    scopeStop.mockResolvedValue({ reason: "Global stop is engaged (tenant)", runStatus: "FAILED", report });
    const { err } = await rerun();
    expect(scopeStop).toHaveBeenCalledWith("run-1", "t-1");
    expect(err?.statusCode).toBe(409);
    expect(err.message).toMatch(/scope_stop_engaged/);
    expect(report).toHaveBeenCalledWith({ push: false, details: { source: "step_rerun", stepId: "rs-1", userId: "u-1" } });
    expect(m.cancelHandoff).not.toHaveBeenCalled();
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
  });
});

describe("rerun × a step on a computer (BIL-02 e)", () => {
  it("is refused before any write, so that its text never reaches a model", async () => {
    seed("Gönder", 0, [SAFE], "FAILED");
    m.stepFindUnique.mockResolvedValue({ ...await m.stepFindUnique(), input: { kind: "computer.effect", v: 2, op: "type", value: "private words" } });
    const { err } = await rerun();
    expect([err?.statusCode, err?.message]).toEqual([409, expect.stringMatching(/computer_step_rerun_refused/)]);
    expect(err.message).not.toContain("private words");
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
  });
});

describe("rerun × another rerun in between (MAL-11 w)", () => {
  it("an attempt made after the first reads: 409, the row goes back, nothing runs, the handoff stays", async () => {
    seed("Gönder", 0, [SAFE], "FAILED");
    m.handoffFindFirst.mockResolvedValue({ status: "OPEN" });
    const before = new Date("2026-12-01T00:00:00.000Z");
    m.stepFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "rs-1b", status: "RUNNING", createdAt: before }).mockResolvedValueOnce({ id: "rs-2" });
    const { err } = await rerun();
    expect(err?.statusCode).toBe(409);
    expect(err.message).toMatch(/step_rerun_conflict/);
    expect(m.stepFindFirst.mock.calls[2][0].where.OR).toEqual([{ status: "COMPLETED", createdAt: { gt: CREATED } }, { createdAt: { gt: before } },
      { id: { not: "rs-1" }, status: "RUNNING", OR: [{ createdAt: { gt: CREATED } }, { startedAt: { gt: CREATED } }] }, { id: "rs-1b", status: { not: "RUNNING" } }]);
    expect(m.cancelHandoff).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
    expectTakenAndPutBack();
  });
});

describe("rerun × STEP_APPROVAL_GATE", () => {
  it("BRA-358: exhausted rerun leaves the handoff and the failed row untouched", async () => {
    // A customer task budget of $1 already spent (MAL-01: no budget = no platform-imposed allowance).
    seed("Gönder", 0, [SAFE], "RUNNING", 1);
    m.seedCost.mockResolvedValue({ totalUsd: 1, counted: new Map() });
    m.handoffFindFirst.mockResolvedValue({ status: "OPEN" });
    const { err } = await rerun();
    expect(err?.statusCode).toBe(409);
    expect(m.cancelHandoff).not.toHaveBeenCalled();
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
  });

  it("kapı açık: aynı ad, riskli adım stepIndex 1 → riskli config taşınır (gevşek ad eşleşmesi güvenli adımı seçmez)", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    seed("Gönder", 1, [SAFE, RISKY]); // find(name) ilk adım SAFE'i seçerdi
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(m.executeStep.mock.calls[0][1].config).toEqual(RISKY.config);
  });

  it("kapı açık: ad uyuşmuyorsa / indeks yoksa belirsiz → 409, executeStep ve durum yazımı yok", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    for (const [name, idx] of [["Başka", 1], ["Gönder", 5]] as const) {
      seed(name, idx, [SAFE, RISKY]);
      const { err } = await rerun();
      expect(err?.statusCode ?? err?.status).toBe(409);
      expect(err.message).toMatch(/step_identity_unresolved/);
    }
    expect(m.executeStep).not.toHaveBeenCalled();
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
  });

  it("kapı açık: eksik order alanı runner gibi dizi indeksine düşer", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    const { order: _o, ...noOrder } = RISKY;
    seed("Gönder", 1, [SAFE, noOrder]);
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(m.executeStep.mock.calls[0][1].config).toEqual(RISKY.config);
  });

  it("kapı çalıştırmadıysa (stepId boş) RunStep önceki durumuna döner", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    seed("Gönder", 1, [SAFE, RISKY]);
    await rerun();
    expectTakenAndPutBack();
  });

  it("teyit #391 r3 Y-r3-2: başka işçi adımı zaten bitirdiyse (lateCompleted, stepId dolu) RunStep RUNNING'de kalmaz, önceki durumuna döner", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    seed("Gönder", 1, [SAFE, RISKY]);
    m.executeStep.mockResolvedValue({ stepId: "rs-old", status: "COMPLETED", lateCompleted: true });
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expectTakenAndPutBack(); // RUNNING'e alma + geri yazma
  });

  it("MAL-11 w: however the rerun ends, the old row gets its own state back (the new attempt has its own row), with RUN_BUDGET_SOURCE on and off", async () => {
    const boom = new Error("no agent");
    const ends = [
      () => m.executeStep.mockRejectedValue(boom),
      ...[
        { stepId: "", status: "INTERRUPTED", costUsd: 0 },
        { stepId: "rs-2", status: "COMPLETED", costUsd: 1, lateCompleted: true },
        { stepId: "rs-2", status: "COMPLETED", costUsd: 0.2 },
        { stepId: "rs-2", status: "FAILED", costUsd: 0.1 },
        { stepId: "rs-2", status: "FAILED", costUsd: 0 },
      ].map((result) => () => m.executeStep.mockResolvedValue(result)),
    ];
    for (const flag of ["true", undefined]) for (const [i, set] of ends.entries()) {
      vi.stubEnv("RUN_BUDGET_SOURCE", flag);
      m.stepUpdateMany.mockClear();
      seed("Gönder", 1, [SAFE, RISKY]);
      set();
      expect((await rerun()).err, `${flag}/${i}`).toBe(i === 0 ? boom : undefined);
      expectTakenAndPutBack(`${flag}/${i}`);
    }
  });

  it("ENT-06 e: the monthly limits are asked before anything is written, and the cost is handed on after the step", async () => {
    const result = { stepId: "rs-2", status: "COMPLETED", costUsd: 3 };
    m.executeStep.mockResolvedValue(result);
    seed("Gönder", 1, [SAFE, RISKY]);
    money.admit.mockRejectedValueOnce(new Error("limit"));
    expect((await rerun()).err.message).toBe("limit");
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
    expect(money.cost).not.toHaveBeenCalled();
    expect((await rerun()).err).toBeUndefined();
    expect(money.admit).toHaveBeenLastCalledWith("t-1", expect.objectContaining({ id: "rs-1", runId: "run-1", stepIndex: 1 }), expect.any(Number));
    expect(money.cost).toHaveBeenCalledWith("t-1", "run-1", result, undefined, 0); // this run is not over: no stand; no cost without a row
  });

  it("MAL-11 w: a put back that finds the row changed, or fails, never hides the step's own answer or error", async () => {
    const boom = new Error("no agent");
    seed("Gönder", 1, [SAFE, RISKY]);
    m.executeStep.mockRejectedValue(boom);
    m.stepUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect((await rerun()).err).toBe(boom);
    m.stepUpdateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("db down"));
    expect((await rerun()).err).toBe(boom);
    const answer = { stepId: "rs-2", status: "COMPLETED", costUsd: 1 };
    m.executeStep.mockResolvedValue(answer);
    m.stepUpdateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("db down"));
    const { err, res } = await rerun();
    expect(err).toBeUndefined();
    expect(res.json).toHaveBeenCalledTimes(1);
  });

  it("MAL-11 w: 409 without a run when the row changed since it was read (two requests at once)", async () => {
    seed("Gönder", 1, [SAFE, RISKY]);
    m.handoffFindFirst.mockResolvedValue({ status: "OPEN" });
    m.stepUpdateMany.mockResolvedValue({ count: 0 });
    const { err } = await rerun();
    expect(err?.statusCode).toBe(409);
    expect(err.message).toMatch(/step_rerun_conflict/);
    expect(m.stepUpdateMany).toHaveBeenCalledTimes(1);
    expect(m.cancelHandoff).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
  });

  it("MAL-11 w: 409 before any write when a later attempt of the step completed", async () => {
    seed("Gönder", 1, [SAFE, RISKY]);
    m.stepFindFirst.mockResolvedValue({ id: "rs-2" });
    const { err } = await rerun();
    expect(err?.statusCode).toBe(409);
    expect(err.message).toMatch(/step_attempt_superseded/);
    expect(m.stepFindFirst.mock.calls[0][0].where).toEqual({
      runId: "run-1", stepIndex: 1, name: "Gönder", status: "COMPLETED", createdAt: { gt: CREATED }, run: OWN_STEP.run });
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
    expect(m.executeStep).not.toHaveBeenCalled();
  });

  it("MAL-11 w: names its own row to the executor, which must not wait for it as another worker's attempt", async () => {
    seed("Gönder", 1, [SAFE, RISKY]);
    await rerun();
    expect(m.executeStep.mock.calls[0][5]).toMatchObject({ rerunOf: "rs-1" });
  });

  it("kapı kapalı: eski gevşek eşleşme değişir DEĞİL ve executeStep'e config VERİLMEZ (prompt birebir eski)", async () => {
    seed("Gönder", 1, [SAFE, RISKY]);
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(m.executeStep.mock.calls[0][1]).toEqual({ name: "Gönder", agentRole: "operator", order: 1 });
    expect(m.executeStep.mock.calls[0][1].config).toBeUndefined();
  });

  it("kapı açık + gated adım + bitmiş koşu (FAILED/CANCELLED/COMPLETED): 409 step_gate_requires_retry, hiçbir yazım yok", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    for (const st of ["FAILED", "CANCELLED", "COMPLETED"]) {
      seed("Gönder", 1, [SAFE, RISKY], st);
      const { err } = await rerun();
      expect(err?.statusCode ?? err?.status).toBe(409);
      expect(err.message).toMatch(/step_gate_requires_retry/);
    }
    expect(m.executeStep).not.toHaveBeenCalled();
    expect(m.stepUpdateMany).not.toHaveBeenCalled();
  });

  it("kapı açık + gated OLMAYAN adım + FAILED koşu: eski rerun kuralı bozulmaz", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    seed("Gönder", 0, [SAFE, RISKY], "FAILED");
    const { err } = await rerun();
    expect(err).toBeUndefined();
    expect(m.executeStep).toHaveBeenCalledTimes(1);
  });

  it("kapı açık: config false/0/'' (falsy) adım rerun'a taşınır → executeStep gated görür", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    for (const cfg of [false, 0, ""]) {
      m.executeStep.mockClear();
      seed("Gönder", 0, [{ name: "Gönder", agentRole: "operator", order: 0, config: cfg }]);
      await rerun();
      if (m.executeStep.mock.calls[0]) expect(m.executeStep.mock.calls[0][1].config).toBe(cfg);
      else expect(m.executeStep).toHaveBeenCalledTimes(0); // finished-run 409 yolu da kabul
    }
  });

  it("reddedilen rerun açık handoff'u İPTAL ETMEZ; kabul edilen eder (sıra: kimlik/kapı → iptal → yazım)", async () => {
    m.handoffFindFirst.mockResolvedValue({ id: "h1", status: "OPEN" });
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    seed("Başka", 1, [SAFE, RISKY]); // kimlik reddi
    expect((await rerun()).err?.message).toMatch(/step_identity_unresolved/);
    seed("Gönder", 1, [SAFE, RISKY], "FAILED"); // kapı reddi (gated + bitmiş koşu)
    expect((await rerun()).err?.message).toMatch(/step_gate_requires_retry/);
    expect(m.cancelHandoff).not.toHaveBeenCalled();
    seed("Gönder", 1, [SAFE, RISKY], "RUNNING");
    expect((await rerun()).err).toBeUndefined();
    expect(m.cancelHandoff).toHaveBeenCalledTimes(1);
  });
});
