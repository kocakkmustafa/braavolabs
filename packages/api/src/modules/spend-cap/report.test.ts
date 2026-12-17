import { expect, it } from "vitest";
import { breakdown, thresholdCrossing } from "./report";

const low = { limit: 100n, spent: 70n, open: 9n };
const high = { ...low, open: 10n };
it.each(["agent", "project", "company"] as const)("warns on %s exposure once per upward crossing", (scope) => {
  expect(thresholdCrossing(scope, low, high)).toEqual({ scope, status: "warn" });
  expect(thresholdCrossing(scope, high, { ...high, spent: 80n, open: 0n })).toBeNull();
  expect(thresholdCrossing(scope, high, { ...high, open: 30n })?.status).toBe("exhausted");
  expect(thresholdCrossing(scope, high, low)).toBeNull();
  expect(thresholdCrossing(scope, low, { ...high, spent: -1n })?.status).toBe("unknown");
});
const run = { tenantId: "t", runId: "r" };
const row = { ...run, callId: "1", model: "a", actual: 9007199254740993n };
it("reconciles exact costs per model without counting redeliveries", () => {
  expect(
    breakdown(run, row.actual + 5n, [row, row, { ...row, callId: "2", actual: 2n }, { ...row, model: "b", callId: "3", actual: 3n }]),
  ).toEqual({
    version: "spend-breakdown.v1",
    status: "matched",
    totalMicroUsd: "9007199254740998",
    calls: 3,
    models: [
      { model: "a", microUsd: "9007199254740995" },
      { model: "b", microUsd: "3" },
    ],
  });
});
it("withholds totals on ledger drift, unknown spend, foreign rows or conflicting duplicates", () => {
  expect(breakdown(run, 1n, [row]).status).toBe("mismatch");
  expect(breakdown(run, null, []).status).toBe("unknown");
  for (const patch of [{ tenantId: "foreign" }, { runId: "other" }, { actual: 0n }, { model: "b" }]) {
    expect(breakdown(run, row.actual, [row, { ...row, ...patch }])).toEqual({ version: "spend-breakdown.v1", status: "unknown" });
  }
});
