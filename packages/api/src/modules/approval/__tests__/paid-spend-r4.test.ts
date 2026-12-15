/**
 * BRA-227 PR-3 r4 — P1 (two mutations the r3 tests let through), P2 ("unreadable → limit unknown" in the two places that
 * counted it as 0), P3 (remainingUsd() is optimistic before the first record read and no decision uses it).
 * P1 and P3 tests are green on the current code and go red under the named mutation; P2 tests are red until the fix.
 */
import { describe, expect, it, vi } from "vitest";
import * as paid from "../paid-spend";
import { createPaidSpend, evaluateBudgetAndCap, loadSpendBudget, remainingBudgetMicros, reserveSpend } from "../paid-spend";

const run = (costUsd: unknown) => ({ budgetUsd: 1, jobBudget: null, costUsd });
const stepsDb = (steps: Array<{ costUsd: unknown }>, spendRows: unknown[] = []) => ({
  runStep: { groupBy: vi.fn().mockResolvedValue(steps.length ? [{
    status: "COMPLETED",
    _count: { _all: steps.length, costUsd: steps.filter(s => s.costUsd !== null).length },
    _min: { costUsd: steps[0].costUsd },
    _sum: { costUsd: steps.reduce((total, s) => total + Number(s.costUsd), 0) },
  }] : []) },
  activityLog: { findMany: vi.fn().mockResolvedValue(spendRows) },
});

describe("r4 P1(a): loadSpendBudget never takes the recorded paid spend out of the seed (r2 behaviour must not come back)", () => {
  it("a 0.10 paid reserve row in the record leaves the seed exactly what the steps and run say", async () => {
    const rows = [{ id: "s1", action: "tool.spend", details: { estimatedMicros: 100_000 } }];
    const db = stepsDb([{ costUsd: "0.300000" }], rows);
    const b = await loadSpendBudget(db as never, { tenantId: "t", runId: "r", run: run(0.3), priorCostUsd: 0 });
    expect(b).toEqual({ limitMicros: 1_000_000, seedMicros: 300_000 });
    // and the gate figure then counts the record ON TOP: 1.00 − 0.30 − 0.10
    expect(remainingBudgetMicros(b.limitMicros!, b.seedMicros, 100_000)).toBe(600_000);
  });
});

describe("r4 P1(d): the run's stored cost is a real arm of the seed (failed attempt whose LLM cost is only on run.costUsd)", () => {
  it("S1a: earlier 0.30 completed; failed attempt LLM 0.10 + paid 0.20 (run.costUsd 0.60, record 0.20) → seed 0.60, computed remaining 0.20 ≤ real 0.40", async () => {
    const db = stepsDb([{ costUsd: "0.300000" }]);
    const b = await loadSpendBudget(db as never, { tenantId: "t", runId: "r", run: run(0.6), priorCostUsd: 0 });
    expect(b.seedMicros).toBe(600_000); // the stored arm; completed + prior alone would say 0.30
    const computed = remainingBudgetMicros(b.limitMicros!, b.seedMicros, 200_000);
    const real = 1_000_000 - (300_000 + 100_000 + 200_000); // earlier 0.30 + attempt LLM 0.10 + attempt paid 0.20 → 0.40 left
    expect(computed).toBe(200_000); // paid 0.20 counted twice (inside run.costUsd and in the record): the deliberate safe side
    expect(computed).toBeLessThanOrEqual(real);
    // without the stored arm (seed 0.30) the figure would be 0.50 > real 0.40
    expect(1_000_000 - 300_000 - 200_000).toBeGreaterThan(real);
  });
});

describe("r4 P2: an unreadable value on the paid path → limit unknown (every paid call refuses)", () => {
  it("a COMPLETED step whose cost is NULL → limit unknown (executor.ts:665 always writes a cost on COMPLETED, so NULL is not a legit state)", async () => {
    const db = stepsDb([{ costUsd: "0.100000" }, { costUsd: null }]);
    const b = await loadSpendBudget(db as never, { tenantId: "t", runId: "r", run: run(0), priorCostUsd: 0 });
    expect(b.limitMicros).toBeNull();
  });
  it("a paused leg whose stored cost was unreadable or negative (priorCostUnreadable) → limit unknown", async () => {
    const db = stepsDb([]);
    const b = await loadSpendBudget(db as never, { tenantId: "t", runId: "r", run: run(0), priorCostUsd: 0, priorCostUnreadable: true } as never);
    expect(b.limitMicros).toBeNull();
    const ok = await loadSpendBudget(stepsDb([]) as never, { tenantId: "t", runId: "r", run: run(0), priorCostUsd: 0, priorCostUnreadable: false } as never);
    expect(ok.limitMicros).toBe(1_000_000);
  });
  it("priorCostUnreadable(raw): NULL/absent is a legit 0 (a row may carry no cost: the failed-step write stores one only when > 0; the park always writes one); negative, NaN, text, Infinity are unreadable", () => {
    const f = (paid as unknown as { priorCostUnreadable?: (v: unknown) => boolean }).priorCostUnreadable;
    expect(typeof f).toBe("function");
    for (const v of [null, undefined, 0, 0.25, "0.250000"]) expect(f!(v), String(v)).toBe(false);
    for (const v of [-1, NaN, Infinity, "abc", "-0.5", {}]) expect(f!(v), String(v)).toBe(true);
  });
});

describe("r4 P3: remainingUsd() is optimistic before the first record read and NO decision uses it", () => {
  it("BRA-358: siblings can each reserve 40 cents, but cannot reuse their own share", async () => {
    const records: Array<{ id: string; action: string; details: unknown }> = [];
    const tx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ status: "RUNNING" }],
      activityLog: {
        findMany: async () => records,
        create: async ({ data }: { data: { action: string; details: unknown } }) => {
          const row = { id: String(records.length), ...data };
          records.push(row);
          return row;
        },
      },
    };
    const sibling = () => createPaidSpend({
      limitMicros: 1_000_000, seedMicros: 0, loopLimitMicros: 500_000,
      loopLlmMicros: () => 50_000, onCharge: () => {},
    });
    const reserve = (spend: ReturnType<typeof sibling>, estimateMicros: number) =>
      reserveSpend({ db: {} as never, tx: (async (fn: (t: unknown) => unknown) => fn(tx)) as never },
        { tenantId: "t", runId: "r", toolName: "x", approvalId: "a", estimateMicros, spend });
    const a = sibling(), b = sibling();
    expect((await reserve(a, 400_000)).ok).toBe(true);
    expect((await reserve(b, 400_000)).ok).toBe(true);
    expect(await reserve(a, 50_001)).toMatchObject({ ok: false, gate: "budget" });
    expect(records).toHaveLength(2);
  });

  it("BRA-358: a pending reservation holds the share and a rollback releases it", async () => {
    const spend = createPaidSpend({
      limitMicros: 1_000_000, seedMicros: 0, loopLimitMicros: 500_000,
      loopLlmMicros: () => 0, onCharge: () => {},
    });
    let pending: number | undefined;
    const create = vi.fn().mockImplementationOnce(async () => {
      pending = spend.loopRemainingMicros();
      throw new Error("rollback");
    }).mockResolvedValueOnce({ id: "ok" });
    const tx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ status: "RUNNING" }],
      activityLog: { findMany: async () => [], create },
    };
    const reserve = () => reserveSpend({ db: {} as never, tx: (async (fn: (t: unknown) => unknown) => fn(tx)) as never },
      { tenantId: "t", runId: "r", toolName: "x", approvalId: "a", estimateMicros: 400_000, spend });
    expect(await reserve()).toMatchObject({ ok: false, gate: "record" });
    expect(pending).toBe(100_000);
    expect(spend.loopRemainingMicros()).toBe(500_000);
    expect((await reserve()).ok).toBe(true);
    expect(spend.loopRemainingMicros()).toBe(100_000);
  });

  it("the optimistic figure: before any record read a sibling's paid 0.80 is not in remainingUsd()", () => {
    const s = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
    expect(s.remainingUsd()).toBe(1);
  });
  it("the gate decision rests on the record read under the lock, not on charged/others: a 0.20 call is refused when the record already holds 0.90", async () => {
    const spend = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
    expect(spend.remainingUsd()).toBe(1); // in-memory view says everything is free
    const create = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([{ status: "RUNNING" }]),
      activityLog: { findMany: vi.fn().mockResolvedValue([{ id: "x", action: "tool.spend", details: { estimatedMicros: 900_000 } }]), create },
    };
    const r = await reserveSpend({ db: {} as never, tx: (async (fn: (t: unknown) => unknown) => fn(tx)) as never }, { tenantId: "t", runId: "r", toolName: "x", approvalId: "a", estimateMicros: 200_000, spend } as never);
    expect(r.ok).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(evaluateBudgetAndCap({ estimateMicros: 200_000, limitMicros: 1_000_000, committedMicros: 0, recordedMicros: 900_000, recordedCount: 1 }).ok).toBe(false);
  });
});
