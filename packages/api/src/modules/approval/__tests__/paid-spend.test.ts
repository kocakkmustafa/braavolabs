/**
 * BRA-227 PR-3 — pure parts of the paid-call budget share (no I/O): money rule, remaining budget, atomic charge,
 * the run-time gates (state, budget, call cap) and the spend ledger rows. EXACT_ACTION_APPROVAL gates all of it
 * (see the executor tests); nothing here reads the flag.
 */
import { describe, expect, it, vi } from "vitest";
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
  buildSpendBudget,
  estimateUsdToMicros,
  remainingBudgetMicros,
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
    expect(PAID_CALLS_PER_MINUTE).toEqual({}); // PR-4 fills it per tool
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

describe("r2 N1 spend budget handed to the loop: every cost counted ONCE, paid spend only from the record", () => {
  const run = (costUsd: unknown) => ({ budgetUsd: 1, jobBudget: null, costUsd });
  it("budget 1.00 · earlier steps 0.30 · paused leg 0.20 (LLM only) → remaining 0.50", () => {
    // run.costUsd already holds the paused leg (runner sums it); the completed rows + the paused row say the same
    const b = buildSpendBudget(run(0.5), 0.2, 0.3, 0);
    expect(gateRemaining(b, 0)).toBe(500_000);
    // a stale run.costUsd (only the earlier steps) is covered by completed + paused
    expect(gateRemaining(buildSpendBudget(run(0.3), 0.2, 0.3, 0), 0)).toBe(500_000);
  });
  it("the same, with a 0.10 paid call recorded in the paused leg → remaining 0.40 (not 0.30, not 0.50)", () => {
    // the paused leg cost 0.30 = 0.20 LLM + 0.10 paid; the paid 0.10 sits in the record AND in the stored costs
    const b = buildSpendBudget(run(0.6), 0.3, 0.3, 100_000);
    expect(gateRemaining(b, 100_000)).toBe(400_000);
  });
  it("the larger of the two sources wins; never below zero", () => {
    expect(buildSpendBudget(run(0.9), 0.2, 0.3, 0).seedMicros).toBe(900_000);
    expect(buildSpendBudget(run(0), 0, 0, 5_000_000).seedMicros).toBe(0);
  });
  it("limit = min(run, job maxUsd)", () => {
    expect(buildSpendBudget({ budgetUsd: "2.000000", jobBudget: { maxUsd: 1.5 }, costUsd: null }, 0, 0, 0).limitMicros).toBe(1_500_000);
  });
  it("an unreadable stored cost, prior cost, completed sum or budget leaves no limit (every paid call refuses)", () => {
    expect(buildSpendBudget(run("junk"), 0, 0, 0).limitMicros).toBeNull();
    expect(buildSpendBudget(run(0), NaN, 0, 0).limitMicros).toBeNull();
    expect(buildSpendBudget(run(0), 0, NaN, 0).limitMicros).toBeNull();
    expect(buildSpendBudget({ budgetUsd: null, jobBudget: null, costUsd: 0 }, 0, 0, 0).limitMicros).toBeNull();
  });
  it("property: over 200 random runs the remaining is never LARGER than the true remaining", () => {
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const micro = (max: number) => Math.floor(rnd() * max);
    for (let i = 0; i < 200; i++) {
      const limit = 1_000_000 + micro(4_000_000);
      const prevLlm = micro(300_000), prevPaid = micro(200_000);
      const pauseLlm = micro(300_000), pausePaid = micro(200_000);
      const trueSpent = prevLlm + prevPaid + pauseLlm + pausePaid;
      const recorded = prevPaid + pausePaid;
      // stored costs may lag, match or run ahead of the truth
      const stored = [0, prevLlm + prevPaid, trueSpent, trueSpent + micro(100_000)][micro(4)];
      const b = buildSpendBudget({ budgetUsd: limit / 1e6, jobBudget: null, costUsd: stored / 1e6 }, (pauseLlm + pausePaid) / 1e6, (prevLlm + prevPaid) / 1e6, recorded);
      const got = gateRemaining(b, recorded);
      expect(got, `scenario ${i}`).not.toBeNull();
      expect(got!).toBeLessThanOrEqual(limit - trueSpent);
    }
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
  const reserve = (id: string, micros: number) => ({ id, action: "tool.spend", details: { estimatedMicros: micros } });
  const adjust = (spendId: string, micros: number) => ({ id: `a-${spendId}`, action: "tool.spend.adjust", details: { spendId, actualMicros: micros } });
  it("sums the estimates; counts the calls", () => {
    expect(sumRecordedSpend([reserve("1", 100), reserve("2", 250)])).toEqual({ micros: 350, count: 2 });
  });
  it("an adjustment lowers one call to min(actual, estimate); a larger 'actual' never raises it", () => {
    expect(sumRecordedSpend([reserve("1", 100), adjust("1", 40)]).micros).toBe(40);
    expect(sumRecordedSpend([reserve("1", 100), adjust("1", 900)]).micros).toBe(100);
    expect(sumRecordedSpend([reserve("1", 100), adjust("1", 60), adjust("1", 40)]).micros).toBe(40);
  });
  it("result rows and other actions are not money and not calls", () => {
    const r = sumRecordedSpend([reserve("1", 100), { id: "r", action: "tool.spend.result", details: { spendId: "1", outcome: "failed" } }, { id: "x", action: "other", details: {} }]);
    expect(r).toEqual({ micros: 100, count: 1 });
  });
  it("a reserve row with an unreadable estimate is counted at the cap value so the gate fails closed", () => {
    const r = sumRecordedSpend([{ id: "1", action: "tool.spend", details: { estimatedMicros: "x" } }]);
    expect(r.micros).toBe(Number.MAX_SAFE_INTEGER);
  });
});
