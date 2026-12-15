import { describe, expect, it } from "vitest";
import { stepAllowanceMicros } from "../loop-budget";

describe("BRA-358 step allowance", () => {
  const run = { budgetUsd: 1, jobBudget: { maxUsd: 0.8 }, costUsd: 0.2 };
  const group = { spentUsd: 0.3, counted: new Map([["step", 0.1]]), activeSteps: 1 };

  it("applies the lower job cap and only the uncounted increase on a resumed row", () => {
    expect(stepAllowanceMicros(run, group, "step", 0.1)).toBe(500_000);
    expect(stepAllowanceMicros(run, group, "step", 0.15)).toBe(450_000);
    expect(stepAllowanceMicros(run, group, "missing", 0.15)).toBe(350_000);
  });

  it("honors a higher recorded total and rounds each parallel share down", () => {
    expect(stepAllowanceMicros({ ...run, costUsd: 0.4 }, { ...group, activeSteps: 3 }, "step", 0.1)).toBe(133_333);
  });

  it("does not allocate a negative, exhausted or unreadable amount", () => {
    for (const maxUsd of [0, 0.3, -1, "bad", NaN]) {
      expect(stepAllowanceMicros({ ...run, jobBudget: { maxUsd } }, group, "step", 0)).toBe(0);
    }
    expect(stepAllowanceMicros(run, { ...group, activeSteps: 0 }, "step", 0)).toBe(0);
  });
});
