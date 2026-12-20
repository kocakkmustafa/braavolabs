import { describe, expect, it } from "vitest";
import { authorizedValue, budgetMicros, parseBudget } from "./scope-limits";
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

describe("AJS-03 alert delivery schedule (pure)", () => {
  const t = 1_000_000_000;
  it("sends first, then waits for a live lease and the backoff", () => {
    expect(nextStep([], t)).toBe("send");
    expect(nextStep([{ outcome: "sending", at: t }], t + LEASE_MS - 1)).toBe("wait");
    const failed = [{ outcome: "sending", at: t }, { outcome: "retry", at: t + 10 }];
    expect(nextStep(failed, t + 10 + backoffMs(1) - 1)).toBe("wait");
    expect(nextStep(failed, t + 10 + backoffMs(1))).toBe("send");
  });

  it("treats an expired sending lease as a crashed attempt", () => {
    expect(nextStep([{ outcome: "sending", at: t }], t + LEASE_MS + backoffMs(1))).toBe("send");
  });

  it("stops after a final outcome or the attempt limit", () => {
    for (const outcome of ["accepted", "obsolete", "abandoned"]) {
      expect(nextStep([{ outcome: "sending", at: t }, { outcome, at: t + 1 }], t + 1e9)).toBe("done");
    }
    const exhausted = Array.from({ length: MAX_ATTEMPTS }, (_, i) => [
      { outcome: "sending", at: t + i * 10 }, { outcome: "retry", at: t + i * 10 + 1 },
    ]).flat();
    expect(nextStep(exhausted, t + 1e9)).toBe("abandon");
  });

  it("caps the backoff at 15 minutes", () => {
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(20)).toBe(900_000);
  });
});
