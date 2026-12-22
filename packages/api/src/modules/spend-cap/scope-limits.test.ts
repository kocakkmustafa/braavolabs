import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { agentStoredBudget, assertExpectedBudget, authorizedValue, budgetMicros, expectedBudget, parseBudget } from "./scope-limits";
import { backoffMs, LEASE_MS, MAX_ATTEMPTS, nextStep } from "./alert-delivery";

describe("AJS-03 authorized project limit (pure)", () => {
  it("parses budgets with the company validator", () => {
    expect(parseBudget(undefined)).toBeNull();
    expect(parseBudget(null)).toBeNull();
    expect(parseBudget(0)).toBe(0);
    expect(parseBudget(12.5)).toBe(12.5);
    for (const bad of [-1, 1.005, "5", Number.NaN, Infinity, 1_000_001, {}]) expect(parseBudget(bad)).toBe(false);
  });

  it("converts dollars to micro-USD exactly", () => {
    expect(budgetMicros(0)).toBe(0n);
    expect(budgetMicros(0.01)).toBe(10_000n);
    expect(budgetMicros(12.5)).toBe(12_500_000n);
    expect(budgetMicros(1_000_000)).toBe(1_000_000_000_000n);
    expect(budgetMicros(0.29)).toBe(290_000n);
  });

  it("reads the expected limit: absent is not null, and a bad value is a 400", () => {
    for (const absent of [undefined, null, {}, { monthlyBudgetUsd: 5 }, "x"]) expect(expectedBudget(absent)).toBeUndefined();
    expect(expectedBudget({ expectedMonthlyBudgetUsd: null })).toBeNull();
    expect(expectedBudget({ expectedMonthlyBudgetUsd: 0 })).toBe(0);
    expect(expectedBudget({ expectedMonthlyBudgetUsd: 12.5 })).toBe(12.5);
    for (const bad of ["5", -1, 1.005, 1_000_001, {}]) {
      expect(() => expectedBudget({ expectedMonthlyBudgetUsd: bad })).toThrow(expect.objectContaining({ statusCode: 400 }));
    }
  });

  it("refuses a write over a limit the caller did not see", () => {
    const refused = (monthlyBudgetUsd: number | null, limitReadable: boolean) => expect.objectContaining({
      statusCode: 409, code: "BUDGET_CHANGED", details: { monthlyBudgetUsd, limitReadable },
    });
    for (const [stored, expected] of [[5, undefined], ["malformed", undefined], [5, 5], [0, 0], [undefined, null], [null, null]] as const) {
      expect(() => assertExpectedBudget(stored, expected)).not.toThrow();
    }
    expect(() => assertExpectedBudget(7, 5)).toThrow(refused(7, true));
    expect(() => assertExpectedBudget(0, null)).toThrow(refused(0, true));
    expect(() => assertExpectedBudget(undefined, 0)).toThrow(refused(null, true));
    expect(() => assertExpectedBudget("malformed", null)).toThrow(refused(null, false));
  });

  it("accepts a stored budget only when it equals the latest audited record", () => {
    const none = { exists: false, value: undefined };
    expect(authorizedValue(undefined, none)).toBeNull();
    expect(authorizedValue(25, none)).toBe(false);
    expect(authorizedValue(25, { exists: true, value: 25 })).toBe(25);
    expect(authorizedValue(0, { exists: true, value: 0 })).toBe(0);
    expect(authorizedValue(25, { exists: true, value: 10 })).toBe(false);
    expect(authorizedValue(undefined, { exists: true, value: null })).toBeNull();
    expect(authorizedValue(undefined, { exists: true, value: 25 })).toBe(false);
    expect(authorizedValue(25, { exists: true, value: null })).toBe(false);
    expect(authorizedValue("25", { exists: true, value: "25" })).toBe(false);
    expect(authorizedValue(25, { exists: true, value: "malformed" })).toBe(false);
  });
});

describe("AJS-03 b stored agent budget (pure)", () => {
  it("reads the NUMERIC(12,2) column through its exact text", () => {
    expect(agentStoredBudget(null)).toBeNull();
    expect(agentStoredBudget(undefined)).toBeNull();
    expect(agentStoredBudget(new Prisma.Decimal("12.50"))).toBe(12.5);
    expect(agentStoredBudget(new Prisma.Decimal("0"))).toBe(0);
    expect(agentStoredBudget(new Prisma.Decimal("0.29"))).toBe(0.29);
    expect(agentStoredBudget(12.5)).toBe("malformed");
    expect(agentStoredBudget(new Prisma.Decimal("-1"))).toBe("malformed");
    // Above the validator's ceiling: stored, but never authorized.
    expect(authorizedValue(agentStoredBudget(new Prisma.Decimal("2000000.00")), { exists: true, value: 2_000_000 })).toBe(false);
    expect(authorizedValue(agentStoredBudget(new Prisma.Decimal("12.50")), { exists: true, value: 12.5 })).toBe(12.5);
  });
});

describe("AJS-03 alert delivery schedule (pure)", () => {
  const t = 1_000_000_000;
  it("sends first, then waits for a live lease and the backoff", () => {
    expect(nextStep(null, t)).toBe("send");
    expect(nextStep({ attempts: 1, outcome: "sending", due: t + LEASE_MS }, t + LEASE_MS - 1)).toBe("wait");
    const failed = { attempts: 1, outcome: "retry", due: t + backoffMs(1) };
    expect(nextStep(failed, t + backoffMs(1) - 1)).toBe("wait");
    expect(nextStep(failed, t + backoffMs(1))).toBe("send");
  });

  it("treats an expired sending lease as a crashed attempt", () => {
    expect(nextStep({ attempts: 1, outcome: "sending", due: t + LEASE_MS }, t + LEASE_MS)).toBe("send");
  });

  it("stops after a final outcome or the attempt limit", () => {
    for (const outcome of ["accepted", "obsolete", "abandoned"]) {
      expect(nextStep({ attempts: 1, outcome, due: null }, t + 1e9)).toBe("done");
    }
    expect(nextStep({ attempts: MAX_ATTEMPTS, outcome: "retry", due: t }, t + 1e9)).toBe("abandon");
    expect(nextStep({ attempts: MAX_ATTEMPTS, outcome: "retry", due: t + 10 }, t)).toBe("wait");
  });

  it("caps the backoff at 15 minutes", () => {
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(20)).toBe(900_000);
  });
});
