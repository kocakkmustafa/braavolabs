import { expect, it } from "vitest";
import { breakdown, jobCostByAgent, thresholdCrossing } from "./report";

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

const charge = { ...row, agentId: "worker" };
it("explains a job across shared models and multiple agents without replay drift", () => {
  const rows = [
    charge,
    { ...charge, callId: "2", actual: 2n, model: "b" },
    charge,
    { ...charge, callId: "3", actual: 4n, agentId: "manager" },
  ];
  expect(jobCostByAgent(run, row.actual + 6n, rows)).toEqual({
    version: "job-agent-cost.v1",
    status: "matched",
    runId: "r",
    calls: 3,
    totalMicroUsd: "9007199254740999",
    models: [
      { model: "a", microUsd: "9007199254740997" },
      { model: "b", microUsd: "2" },
    ],
    agents: [
      {
        agentId: "worker",
        calls: 2,
        microUsd: "9007199254740995",
        models: [
          { model: "a", microUsd: "9007199254740993" },
          { model: "b", microUsd: "2" },
        ],
      },
      { agentId: "manager", calls: 1, microUsd: "4", models: [{ model: "a", microUsd: "4" }] },
    ],
  });
});
it("suppresses all attribution on incomplete, conflicting or foreign evidence", () => {
  for (const patch of [
    { agentId: " " },
    { agentId: "another" },
    { tenantId: "other" },
    { runId: "other" },
    { model: "b" },
    { actual: 0n },
    { callId: "" },
  ]) {
    expect(jobCostByAgent(run, row.actual, [charge, { ...charge, ...patch }])).toEqual({ version: "job-agent-cost.v1", status: "unknown" });
  }
  expect(jobCostByAgent(run, 1n, [charge])).toEqual({ version: "job-agent-cost.v1", status: "mismatch" });
  expect(jobCostByAgent(run, null, [])).toEqual({ version: "job-agent-cost.v1", status: "unknown" });
});
it("keeps an explicit zero charge distinct from absent evidence", () => {
  expect(jobCostByAgent(run, 0n, [{ ...charge, actual: 0n }])).toMatchObject({ status: "matched", calls: 1, agents: [{ microUsd: "0" }] });
});
