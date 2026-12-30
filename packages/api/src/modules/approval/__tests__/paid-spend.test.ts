/**
 * BRA-227 PR-3 — pure parts of the paid-call budget share (no I/O): money rule, remaining budget, atomic charge,
 * the run-time gates (state, budget, call cap) and the spend ledger rows. EXACT_ACTION_APPROVAL gates all of it
 * (see the executor tests); nothing here reads the flag.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PAID_CALLS_PER_RUN,
  PAID_GATE_ORDER,
  PAID_CALLS_PER_MINUTE,
  createPaidSpend,
  evaluatePaidGates,
  resolveSpendLimit,
  usdToMicros,
  microsToUsd,
  sumRecordedSpend,
  recordSpendAdjust,
  buildSpendBudget,
  estimateUsdToMicros,
  remainingBudgetMicros,
  loadSpendBudget,
} from "../paid-spend";

describe("P7 money rule: one integer micro-dollar rule (runs.budget_usd is Decimal(10,6))", () => {
  it("rounds to whole micro-dollars, so float sums do not decide a boundary", () => {
    expect(usdToMicros(0.1 + 0.2)).toBe(300_000); // 0.30000000000000004
    expect(usdToMicros(0.3)).toBe(300_000);
    expect(microsToUsd(300_000)).toBe(0.3);
  });
  it("rejects NaN, Infinity, negatives, non-numbers", () => {
    for (const bad of [NaN, Infinity, -Infinity, -0.01, "1", null, undefined, [1], {}]) expect(usdToMicros(bad)).toBeNull();
  });
  it("boundary: remaining exactly equal → passes, one micro-dollar more → RET", () => {
    const base = { runStatus: "RUNNING", limitMicros: 1_000_000, committedMicros: 400_000, recordedMicros: 100_000, recordedCount: 1 };
    expect(evaluatePaidGates({ ...base, estimateMicros: 500_000 }).ok).toBe(true);
    const over = evaluatePaidGates({ ...base, estimateMicros: 500_001 });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.gate).toBe("budget");
  });
  it("one cent short of the estimate → RET (design §10 item 15)", () => {
    const v = evaluatePaidGates({ runStatus: "RUNNING", limitMicros: 1_000_000, committedMicros: 0, recordedMicros: 0, recordedCount: 0, estimateMicros: usdToMicros(1.01)! });
    expect(v.ok).toBe(false);
  });
});

describe("P2 gates (all fail-closed), in the documented order", () => {
  const ok = { runStatus: "RUNNING", estimateMicros: 10, limitMicros: 1_000_000, committedMicros: 0, recordedMicros: 0, recordedCount: 0 };
  it("gate order and constants live in one place", () => {
    expect([...PAID_GATE_ORDER]).toEqual(["run_state", "budget", "call_cap", "rate_limit"]);
    expect(MAX_PAID_CALLS_PER_RUN).toBe(10);
    expect(PAID_CALLS_PER_MINUTE).toEqual({ generate_image: 5, generate_video: 2, text_to_speech: 10, web_research_deep: 3 }); // PR-4b filled it (was {} in PR-4a)
  });
  it("(i) only RUNNING passes; PAUSED, CANCELLED, WAITING_APPROVAL, unreadable (null) and anything else are refused", () => {
    expect(evaluatePaidGates(ok).ok).toBe(true);
    for (const s of ["PAUSED", "CANCELLED", "WAITING_APPROVAL", "PENDING", "COMPLETED", "FAILED", "running", "", null, "UNREADABLE"]) {
      const v = evaluatePaidGates({ ...ok, runStatus: s });
      expect(v.ok, String(s)).toBe(false);
      if (!v.ok) expect(v.gate).toBe("run_state");
    }
  });
  it("(ii) undefined budget is a refusal, never unlimited", () => {
    const v = evaluatePaidGates({ ...ok, limitMicros: null });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.gate).toBe("budget");
  });
  it("(ii) an unusable estimate is refused", () => {
    expect(evaluatePaidGates({ ...ok, estimateMicros: null }).ok).toBe(false);
  });
  it("(iii) per-run cap of 10: the 10th call passes, the 11th is refused", () => {
    expect(evaluatePaidGates({ ...ok, recordedCount: 9 }).ok).toBe(true);
    const v = evaluatePaidGates({ ...ok, recordedCount: 10 });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.gate).toBe("call_cap");
  });
  it("(iv) the per-minute rate gate is an interface: a text from it refuses, last in order; absent = not asked", () => {
    expect(evaluatePaidGates({ ...ok, rateLimited: null }).ok).toBe(true);
    const v = evaluatePaidGates({ ...ok, rateLimited: "Rate limit exceeded" });
    expect(!v.ok && v.gate).toBe("rate_limit");
    // earlier gates win
    const both = evaluatePaidGates({ ...ok, runStatus: "PAUSED", rateLimited: "Rate limit exceeded" });
    expect(!both.ok && both.gate).toBe("run_state");
  });
});

describe("P3 remaining budget = min(run, job) − (loop + seed + recorded)", () => {
  it("min of run budget and job maxUsd; absent job budget leaves the run budget; invalid job budget refuses", () => {
    expect(resolveSpendLimit(5, { maxUsd: 2 })).toEqual({ limitMicros: 2_000_000 });
    expect(resolveSpendLimit(1, { maxUsd: 2 })).toEqual({ limitMicros: 1_000_000 });
    expect(resolveSpendLimit(1, null)).toEqual({ limitMicros: 1_000_000 });
    expect(resolveSpendLimit("1.500000", { maxTokens: 5 })).toEqual({ limitMicros: 1_500_000 });
    expect(resolveSpendLimit(1, { maxUsd: -1 }).limitMicros).toBeNull();
    expect(resolveSpendLimit(1, "garbage").limitMicros).toBeNull();
  });
  it("undefined / unreadable run budget → no limit known → refuse (never unlimited)", () => {
    for (const bad of [null, undefined, NaN, "x", -1]) expect(resolveSpendLimit(bad, null).limitMicros).toBeNull();
    expect(resolveSpendLimit(null, { maxUsd: 3 }).limitMicros).toBeNull();
  });
  it("remainingUsd = limit − (seed + loop LLM cost + own charges)", () => {
    let loop = 100_000;
    const s = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 200_000, loopLlmMicros: () => loop, onCharge: () => {} });
    expect(s.remainingUsd()).toBe(0.7);
    expect(s.charge(0.25).ok).toBe(true);
    expect(s.remainingUsd()).toBe(0.45);
    loop = 150_000;
    expect(s.remainingUsd()).toBe(0.4);
  });
  it("no limit → remainingUsd is 0 and every positive charge is refused", () => {
    const s = createPaidSpend({ limitMicros: null, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
    expect(s.remainingUsd()).toBe(0);
    expect(s.charge(0.000001).ok).toBe(false);
  });
  it("charge is atomic: 5 parallel calls in one turn can never exceed the remainder", async () => {
    const onCharge = vi.fn();
    const s = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge });
    const results = await Promise.all(Array.from({ length: 5 }, async () => s.charge(0.3)));
    expect(results.filter((r) => r.ok)).toHaveLength(3); // 0.9 fits, a 4th would be 1.2
    expect(s.remainingUsd()).toBe(0.1);
    expect(onCharge).toHaveBeenCalledTimes(3);
    expect(onCharge.mock.calls.reduce((a, c) => a + c[0], 0)).toBe(900_000);
  });
  it("boundary: exactly the remainder passes, one micro-dollar more does not", () => {
    const s = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
    expect(s.charge(1.000001).ok).toBe(false);
    expect(s.charge(1).ok).toBe(true);
    expect(s.remainingUsd()).toBe(0);
  });
  it("bad amounts (NaN, Infinity, negative) are refused and change nothing", () => {
    const onCharge = vi.fn();
    const s = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge });
    for (const bad of [NaN, Infinity, -1]) expect(s.charge(bad).ok).toBe(false);
    expect(onCharge).not.toHaveBeenCalled();
    expect(s.remainingUsd()).toBe(1);
  });
});

/** What the gate sees: limit − (seed + recorded paid rows), micro-dollars. */
const gateRemaining = (b: { limitMicros: number | null; seedMicros: number }, recordedMicros: number) =>
  b.limitMicros === null ? null : remainingBudgetMicros(b.limitMicros, b.seedMicros, recordedMicros);

const rowOf = (costUsd: unknown) => ({ budgetUsd: 1, jobBudget: null, costUsd });

describe("r3 M1 seed = max(run.costUsd, completed + paused leg); recorded paid spend is counted ON TOP (safe side, never subtracted)", () => {
  it("(1) budget 1.00 · earlier 0.30 · paused leg 0.20 (LLM only) → remaining 0.50 (the paused leg is not counted twice)", () => {
    expect(gateRemaining(buildSpendBudget(rowOf(0.5), 0.2, 0.3), 0)).toBe(500_000);
    expect(gateRemaining(buildSpendBudget(rowOf(0.3), 0.2, 0.3), 0)).toBe(500_000); // stale run.costUsd is covered by the rows
  });
  it("(2) the same with a 0.10 paid call recorded in the paused leg → remaining 0.30 (0.40 would over-spend when that amount is outside the seed)", () => {
    expect(gateRemaining(buildSpendBudget(rowOf(0.6), 0.3, 0.3), 100_000)).toBe(300_000);
  });
  it("(3f) a failed attempt's paid 0.20 is in the record but not in any step cost: remaining ≤ the real remaining", () => {
    // earlier steps 0.30 completed; the failed attempt spent 0.20 paid that no step row carries; the retry has no paused leg
    expect(gateRemaining(buildSpendBudget(rowOf(0.3), 0, 0.3), 200_000)).toBe(500_000);
  });
  it("(3e) crash recovery: the crashed leg's paid 0.30 is only in the record; run.costUsd is stale → remaining ≤ real", () => {
    expect(gateRemaining(buildSpendBudget(rowOf(0.3), 0, 0.3), 300_000)).toBe(400_000);
  });
  it("(3d2) parallel group resume race: a sibling's paid 0.30 is recorded, not yet in the seed → remaining ≤ real", () => {
    expect(gateRemaining(buildSpendBudget(rowOf(0.3), 0, 0.3), 300_000)).toBe(400_000);
  });
  it("unreadable stored cost, prior or completed sum → no limit; limit = min(run, job maxUsd)", () => {
    expect(buildSpendBudget(rowOf("junk"), 0, 0).limitMicros).toBeNull();
    expect(buildSpendBudget(rowOf(0), NaN, 0).limitMicros).toBeNull();
    expect(buildSpendBudget(rowOf(0), 0, NaN).limitMicros).toBeNull();
    expect(buildSpendBudget({ budgetUsd: null, jobBudget: null, costUsd: 0 }, 0, 0).limitMicros).toBeNull();
    expect(buildSpendBudget({ budgetUsd: "2.000000", jobBudget: { maxUsd: 1.5 }, costUsd: null }, 0, 0).limitMicros).toBe(1_500_000);
  });
  it("(4) property: paid spend placed INSIDE and OUTSIDE the seed (failed step, recovered run, parallel step), 500 runs: computed remaining ≤ real remaining", () => {
    let seed = 987654;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const micro = (max: number) => Math.floor(rnd() * max);
    for (let i = 0; i < 500; i++) {
      const limit = 1_000_000 + micro(4_000_000);
      const completedLlm = micro(300_000), completedPaid = micro(200_000);
      const pauseLlm = micro(300_000), pausePaid = micro(200_000);
      const outsidePaid = micro(300_000); // failed attempt / crashed leg / parallel sibling: in the record only
      const knownCost = completedLlm + completedPaid + pauseLlm + pausePaid;
      const recorded = completedPaid + pausePaid + outsidePaid;
      const trueRemaining = limit - (completedLlm + pauseLlm + recorded); // every paid row once, every known LLM cost once
      const stored = [0, completedLlm + completedPaid, knownCost, knownCost + micro(100_000)][micro(4)];
      const b = buildSpendBudget({ budgetUsd: limit / 1e6, jobBudget: null, costUsd: stored / 1e6 }, (pauseLlm + pausePaid) / 1e6, (completedLlm + completedPaid) / 1e6);
      expect(gateRemaining(b, recorded), `scenario ${i}`).toBeLessThanOrEqual(trueRemaining);
    }
  });
});

describe("r3 M2: remainingUsd() never shows more than the safe remainder (own charges and the last record read)", () => {
  it("after the record was read, remainingUsd subtracts the larger of own charges and the recorded total", () => {
    const s = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 100_000, loopLlmMicros: () => 0, onCharge: () => {} });
    expect(s.remainingUsd()).toBe(0.9);
    s.noteRecorded(300_000); // sibling loops' rows are in the record
    expect(s.remainingUsd()).toBe(0.6);
    expect(s.charge(0.600001).ok).toBe(false); // charge uses the same figure
    expect(s.charge(0.6).ok).toBe(true);
    expect(s.remainingUsd()).toBe(0);
  });
  it("own rows that existed before the read are taken out of 'others'; anything else in the record counts as others' (safe side)", () => {
    const s = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
    s.charge(0.5);
    s.noteWritten(500_000);
    s.noteRecorded(600_000, 500_000); // 0.5 own + 0.1 of a sibling
    expect(s.remainingUsd()).toBe(0.4);
    s.noteRecorded(600_000, 0); // own row not yet known to have been written: counted again, never less
    expect(s.remainingUsd()).toBe(-0 + 0); // 1 − 0.5 − 0.6 floored at 0
  });
});

describe("r3 M5 loadSpendBudget reads all attempts tenant-scoped; a failed read leaves no limit", () => {
  const run = { budgetUsd: 1, jobBudget: null, costUsd: 0 };
  it("(a) the step query carries the run id and the tenant condition", async () => {
    const groupBy = vi.fn().mockResolvedValue([{ status: "COMPLETED", _sum: { costUsd: "0.300000" }, _min: { costUsd: "0.300000" }, _count: { _all: 1, costUsd: 1 } }]);
    const db = { runStep: { groupBy }, activityLog: { findMany: vi.fn().mockResolvedValue([]) } };
    const b = await loadSpendBudget(db as never, { tenantId: "tenant-a", runId: "run-9", run, priorCostUsd: 0.2 });
    expect(groupBy.mock.calls[0][0].where).toEqual({ runId: "run-9", run: { pipeline: { company: { tenantId: "tenant-a" } } } });
    expect(b).toEqual({ limitMicros: 1_000_000, seedMicros: 500_000 });
  });
  it("(c) a failing step read → limit unknown (every paid call refuses); an unreadable step cost too", async () => {
    const db = { runStep: { groupBy: vi.fn().mockRejectedValue(new Error("db")) }, activityLog: { findMany: vi.fn() } };
    expect((await loadSpendBudget(db as never, { tenantId: "t", runId: "r", run, priorCostUsd: 0 })).limitMicros).toBeNull();
    const bad = { runStep: { groupBy: vi.fn().mockResolvedValue([{ status: "FAILED", _sum: { costUsd: "junk" }, _min: { costUsd: "junk" }, _count: { _all: 1, costUsd: 1 } }]) }, activityLog: { findMany: vi.fn() } };
    expect((await loadSpendBudget(bad as never, { tenantId: "t", runId: "r", run, priorCostUsd: 0 })).limitMicros).toBeNull();
  });
});

describe("r2 N4: an ESTIMATE rounds up to whole micro-dollars; actuals stay round-to-nearest", () => {
  it("0.0000004 → 1; 0.0000015 → 2; 0.3 → 300000 exactly; 0.1+0.2 → 300000", () => {
    expect(estimateUsdToMicros(0.0000004)).toBe(1);
    expect(estimateUsdToMicros(0.0000015)).toBe(2);
    expect(estimateUsdToMicros(0.3)).toBe(300_000);
    expect(estimateUsdToMicros(0.1 + 0.2)).toBe(300_000);
    expect(estimateUsdToMicros(0)).toBe(0);
  });
  it("bad estimates are null", () => {
    for (const bad of [NaN, Infinity, -1, "1", null, [1]]) expect(estimateUsdToMicros(bad)).toBeNull();
  });
  it("the actual cost keeps the nearest rule", () => {
    expect(usdToMicros(0.0000004)).toBe(0);
    expect(usdToMicros(0.0000015)).toBe(2);
  });
});

describe("P4 recorded spend: reserve rows minus nothing, adjusted down by min(actual, estimate) only", () => {
  const scope = { tenantId: "t", runId: "r" };
  beforeEach(() => { vi.stubEnv("JWT_SECRET", "unit-test-only".repeat(4)); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const signed = async (actual: number) => {
    const create = vi.fn().mockResolvedValue({ id: "adjust" });
    expect(await recordSpendAdjust({ activityLog: { create, findMany: vi.fn() } }, {
      ...scope, spendId: "1", estimateMicros: 100, actualUsd: actual / 1_000_000,
    })).toBe(true);
    return { id: "adjust", ...create.mock.calls[0][0].data };
  };
  const reserve = (id: string, micros: number) => ({ id, action: "tool.spend", details: { estimatedMicros: micros } });
  const adjust = (spendId: string, micros: number) => ({ id: `a-${spendId}`, action: "tool.spend.adjust", details: { spendId, actualMicros: micros } });
  it("sums the estimates; counts the calls", () => {
    expect(sumRecordedSpend([reserve("1", 100), reserve("2", 250)])).toEqual({ micros: 350, count: 2 });
  });
  it("accepts the lowest authentic correction once and never raises the estimate", async () => {
    const row = reserve("1", 100);
    const low = await signed(40);
    const high = await signed(60);
    expect(sumRecordedSpend([row, low], scope).micros).toBe(40);
    expect(sumRecordedSpend([row, await signed(900)], scope).micros).toBe(100);
    expect(sumRecordedSpend([row, low, low, high, adjust("1", 0)], scope)).toEqual({ micros: 40, count: 1 });
  });
  it("rejects a changed scope, missing key, malformed proof or unsigned legacy row", async () => {
    const row = reserve("1", 100);
    const valid = await signed(0);
    expect(sumRecordedSpend([row, valid], scope).micros).toBe(0);
    expect(sumRecordedSpend([row, valid], { ...scope, tenantId: "other" }).micros).toBe(100);
    const moved = { ...valid, details: { ...valid.details, runId: "other" } };
    expect(sumRecordedSpend([row, moved], { ...scope, runId: "other" }).micros).toBe(100);
    expect(sumRecordedSpend([row, adjust("1", 0)], scope).micros).toBe(100);
    expect(sumRecordedSpend([row, { ...valid, details: { ...valid.details, proofV1: "bad" } }], scope).micros).toBe(100);
    vi.stubEnv("JWT_SECRET", "");
    expect(sumRecordedSpend([row, valid], scope).micros).toBe(100);
  });
  it("result rows and other actions are not money and not calls", () => {
    const r = sumRecordedSpend([reserve("1", 100), { id: "r", action: "tool.spend.result", details: { spendId: "1", outcome: "failed" } }, { id: "x", action: "other", details: {} }]);
    expect(r).toEqual({ micros: 100, count: 1 });
  });
  it("BRA-356: a later adjustment cannot turn an unreadable estimate into a refund", async () => {
    const r = sumRecordedSpend([{ id: "1", action: "tool.spend", details: { estimatedMicros: "x" } }, await signed(0)], scope);
    expect(r.micros).toBe(Number.MAX_SAFE_INTEGER);
  });
  it("a reserve row with an unreadable estimate is counted at the cap value so the gate fails closed", () => {
    const r = sumRecordedSpend([{ id: "1", action: "tool.spend", details: { estimatedMicros: "x" } }]);
    expect(r.micros).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("a call that is charged when it has ended (connector under the provider spend cap)", () => {
  it.each([[4_000_000, 1_250_000], [4_000_000, 4_000_000], [4_000_000, 7_500_000], [4_000_000, 0]])("estimate %i, final %i: the loop is charged the final amount once", (estimate, final) => {
    const charged: number[] = [];
    const spend = createPaidSpend({ limitMicros: 10_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: m => { charged.push(m); } });
    spend.noteWritten(estimate);
    expect(charged).toEqual([]);
    spend.settleReserved(estimate, final);
    expect(charged).toEqual([final]);
    // what is left for the next call follows the final amount, not the estimate
    expect(spend.charge((10_000_000 - final) / 1_000_000).ok).toBe(true);
  });
});
