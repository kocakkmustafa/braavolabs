import { describe, expect, it } from "vitest";
import { actingAgents, budgetUsdText, runExposure, stepInMonth, type RunLedger } from "./run-budget";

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
  const step = (agentId: string, cost: bigint, settled = 0n, open = 0n, total = cost) => ({ agentId, cost, total, settled, open });
  const run = (over: Partial<RunLedger> = {}): RunLedger => ({
    companyId: "co", projectId: "p", live: false, budget: null, undated: 0n, paid: 5n, admitted: ["a"], agents: new Set(["a", "b"]),
    steps: new Map([["1", step("a", 2n, 4n, 10n)], ["2", step("b", 1n)]]), ...over,
  });
  it("takes the larger record of a step's calls, per step, and adds open holds and paid tools", () => {
    expect(runExposure(run(), null)).toBe(4n + 1n + 10n + 5n);
  });
  it("a hold of an ended step and the cost of another step never hide each other", () => {
    const steps = new Map([["old", step("a", 0n, 3n, 0n, 3n)], ["new", step("a", 2n)]]);
    expect(runExposure(run({ steps, paid: 0n }), null)).toBe(5n);
  });
  it("the undated run cost counts once: less what settled holds show beyond their step's cost", () => {
    const steps = new Map([["1", step("a", 0n, 5n)]]);
    expect(runExposure(run({ steps, undated: 5n, paid: 0n }), null)).toBe(5n);
    expect(runExposure(run({ steps, undated: 8n, paid: 0n }), null)).toBe(8n);
    // the hold's step has its own cost, so the undated rest is other money
    expect(runExposure(run({ steps: new Map([["1", step("a", 0n, 3n, 0n, 3n)]]), undated: 5n, paid: 0n }), null)).toBe(8n);
  });
  it("ENT-06 c: a lost claim's hold hides no other money of the run", () => {
    const both = (lost?: true) => new Map([["1", { ...step("a", 1n, 3n), lost }], ["2", step("a", 0n, 4n)]]);
    expect(runExposure(run({ steps: both(), undated: 6n, paid: 0n }), null)).toBe(3n + 4n);
    expect(runExposure(run({ steps: both(true), undated: 6n, paid: 0n }), null)).toBe(3n + 4n + (6n - 4n));
    // nothing undated: its hold is counted once already
    expect(runExposure(run({ steps: both(true), paid: 0n }), null)).toBe(3n + 4n);
  });
  it("counts paid tools and the budget in full for each agent of the run, never for a stranger", () => {
    expect(runExposure(run(), "a")).toBe(4n + 10n + 5n);
    expect(runExposure(run(), "b")).toBe(1n + 5n);
    expect(runExposure(run(), "z")).toBe(0n);
    expect(runExposure(run({ admitted: null }), "z")).toBe(5n);
  });
  it("undated money and a step without an agent count for every agent that may have taken part", () => {
    expect(runExposure(run({ undated: 7n }), "a")).toBe(4n + 10n + 5n + (7n - 2n)); // the first step's hold shows 2 more than its cost
    expect(runExposure(run({ undated: 7n }), "z")).toBe(0n);
    expect(runExposure(run({ steps: new Map([["1", step("", 2n)]]), agents: new Set([""]), paid: 0n }), "z")).toBe(2n);
  });
  it("a live run counts its whole budget, or more once it used more; a finished one only what it used", () => {
    expect(runExposure(run({ live: true, budget: 100n }), null)).toBe(100n);
    expect(runExposure(run({ live: true, budget: 6n }), null)).toBe(20n);
    expect(runExposure(run({ budget: 100n }), null)).toBe(20n);
    expect(runExposure(run({ live: true, budget: 100n }), "z")).toBe(0n);
  });
});

describe("ENT-06 b which month a step counts in", () => {
  const start = new Date("2026-12-01T00:00:00.000Z");
  const before = new Date(start.getTime() - 1);
  const step = (over: object = {}) => ({ status: "COMPLETED", createdAt: before, startedAt: before, completedAt: before, ...over });
  it("the first instant of the month is in it, the last one of the month before is not", () => {
    expect(stepInMonth(step(), null, start)).toBe(false);
    for (const key of ["createdAt", "startedAt", "completedAt"]) expect(stepInMonth(step({ [key]: start }), before, start)).toBe(true);
  });
  it("a step without its own end takes the run's; a live run has none", () => {
    for (const open of [{ completedAt: null }, { status: "RUNNING" }]) {
      expect(stepInMonth(step(open), before, start)).toBe(false);
      expect(stepInMonth(step(open), start, start)).toBe(true);
      expect(stepInMonth(step(open), null, start)).toBe(true);
    }
  });
});

it("writes exact NUMERIC(10,6) text", () => {
  expect(budgetUsdText(0n)).toBe("0.000000");
  expect(budgetUsdText(1n)).toBe("0.000001");
  expect(budgetUsdText(9_999_999_999n)).toBe("9999.999999");
});
