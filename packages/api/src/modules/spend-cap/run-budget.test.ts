import { describe, expect, it } from "vitest";
import { actingAgents, budgetUsdText, runExposure, type RunLedger } from "./run-budget";

const agents = [
  { id: "a", name: "Writer", role: "content_creator" },
  { id: "b", name: "content_creator", role: "other" },
  { id: "c", name: "op", role: "sales_agent" },
];

describe("ENT-06 b acting agents (executor matching order)", () => {
  it("takes every match of the deciding tier, because the executor's agent list has no order", () => {
    expect(actingAgents([{ agentRole: "content_creator" }], agents)).toEqual({ ids: ["a", "b"], complete: true });
    expect(actingAgents([{ agentRole: "WRITER" }], agents)).toEqual({ ids: ["a"], complete: true });
    expect(actingAgents([{ agentRole: "sales" }], agents)).toEqual({ ids: ["c"], complete: true });
  });
  it("is incomplete when a step has no agent, no match or there are no steps", () => {
    for (const steps of [[], null, [{}], [null], [{ agentRole: "zzz" }], [{ agentRole: "Writer" }, { agentRole: 4 }]]) {
      expect(actingAgents(steps, agents).complete).toBe(false);
    }
  });
});

describe("ENT-06 b run exposure", () => {
  const run = (over: Partial<RunLedger> = {}): RunLedger => ({
    companyId: "co", projectId: "p", live: false, budget: null, cost: 3n, paid: 5n, admitted: ["a"],
    agents: new Map([["a", { steps: 2n, settled: 4n, open: 10n }], ["b", { steps: 1n, settled: 0n, open: 0n }]]), ...over,
  });
  it("takes the largest record of the same calls and adds open holds and paid tools", () => {
    expect(runExposure(run(), null)).toBe(4n + 10n + 5n);
    expect(runExposure(run({ cost: 50n }), null)).toBe(50n + 10n + 5n);
  });
  it("counts paid tools and the budget in full for each agent of the run, never for a stranger", () => {
    expect(runExposure(run(), "a")).toBe(4n + 10n + 5n);
    expect(runExposure(run(), "b")).toBe(1n + 5n);
    expect(runExposure(run(), "z")).toBe(0n);
    expect(runExposure(run({ admitted: null }), "z")).toBe(5n);
  });
  it("a live run counts its whole budget, or more once it used more; a finished one only what it used", () => {
    expect(runExposure(run({ live: true, budget: 100n }), null)).toBe(100n);
    expect(runExposure(run({ live: true, budget: 6n }), null)).toBe(19n);
    expect(runExposure(run({ budget: 100n }), null)).toBe(19n);
    expect(runExposure(run({ live: true, budget: 100n }), "z")).toBe(0n);
  });
});

it("writes exact NUMERIC(10,6) text", () => {
  expect(budgetUsdText(0n)).toBe("0.000000");
  expect(budgetUsdText(1n)).toBe("0.000001");
  expect(budgetUsdText(9_999_999_999n)).toBe("9999.999999");
});
