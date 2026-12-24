import { describe, expect, it } from "vitest";
import { MetadataLedger, decideBudget } from "../../modules/spend-cap/budget-contract";
import { PLATFORM_SPEND_POLICY } from "../../modules/spend-cap/route-policy";
import { createLocalResourceMeter } from "../hosted-resources";
import { compareMeasuredToQuotas } from "../resource-quotas";

const zero = { settledMicros: 0n, openMicros: 0n, unknownCostCalls: 0, unknownOpenCalls: 0 };
const route = (r: string, over: Partial<typeof zero> = {}) => ({ route: r, ...zero, ...over });
const P = route("platform");
const query = (scope: Record<string, string>, worstCaseMicros: string | null) => ({
  version: "budget-query.v1",
  callId: "c1",
  route: "tenant-key",
  provider: "ANTHROPIC",
  model: "m",
  worstCaseMicros,
  scope: { companyId: "co", ...scope },
});

describe("EK4-06 measured resources vs the quotas of the spending policy", () => {
  it("reports hosted infrastructure without any quota, even when the meter had synthetic thresholds", () => {
    const meter = createLocalResourceMeter({ cpuMicros: 1, storedBytes: 1, notificationAttempts: 0 });
    meter.recordCpu({ user: 5, system: 5 });
    meter.put("k", "abcdef");
    meter.recordAttempt();
    expect(meter.report().exceeded).toHaveLength(3);
    const out = compareMeasuredToQuotas({ hosted: meter.report().usage, spend: [P] });
    expect(out.valid).toBe(true);
    if (!out.valid) return;
    expect(out.hosted).toEqual([
      { resource: "cpuMicros", measured: 10, quota: null, status: "no-quota", basis: "infra-separate" },
      { resource: "storedBytes", measured: 6, quota: null, status: "no-quota", basis: "infra-separate" },
      { resource: "notificationAttempts", measured: 1, quota: null, status: "no-quota", basis: "infra-separate" },
    ]);
    expect(out.stops).toEqual([]);
  });

  it("platform keys: 0 means OFF, so any measured spend, hold or unpriced call is a breach with no approval", () => {
    const clean = compareMeasuredToQuotas({ spend: [P] });
    expect(clean.valid && clean.routes?.[0]).toMatchObject({ route: "platform", quotaMicros: "0", status: "off" });
    expect(clean.stops).toEqual([]);
    for (const over of [{ settledMicros: 1n }, { openMicros: 1n }, { unknownCostCalls: 1 }, { unknownOpenCalls: 1 }]) {
      const out = compareMeasuredToQuotas({ spend: [route("platform", over)] });
      expect(out.valid && out.routes?.[0]).toMatchObject({ status: "breach", approval: "none" });
      expect(out.stops).toEqual([{ reason: "platform-off", approval: "none" }]);
    }
  });

  it("platform quota is read from PLATFORM_SPEND_POLICY", () => {
    const out = compareMeasuredToQuotas({ spend: [P] });
    expect(PLATFORM_SPEND_POLICY.monthlyCapMicros).toBe(0n);
    expect(out.valid && out.routes?.[0]).toMatchObject({ quotaMicros: PLATFORM_SPEND_POLICY.monthlyCapMicros.toString() });
  });

  it("local models and subscriptions are exempt however large the usage", () => {
    const out = compareMeasuredToQuotas({
      spend: [P, route("local", { settledMicros: 10n ** 15n, unknownCostCalls: 99 }), route("subscription", { settledMicros: 5n })],
    });
    expect(out.valid && out.routes?.map((r) => r.status)).toEqual(["off", "exempt", "exempt"]);
    expect(out.stops).toEqual([]);
  });

  it("customer key without a budget has no platform-imposed limit, priced or not", () => {
    const out = compareMeasuredToQuotas({
      spend: [P, route("tenant-key", { settledMicros: 10n ** 12n, unknownCostCalls: 3 })],
      customerBudgets: [{ scope: "company", limit: null, spent: 10n ** 12n, open: 0n }],
    });
    expect(out.valid && out.routes?.[1]).toMatchObject({ status: "customer-budgets", quotaMicros: null });
    expect(out.valid && out.budgets[0]).toMatchObject({ status: "no-budget", approval: null });
    expect(out.stops).toEqual([]);
  });

  it("customer budgets: within, reached at the limit (spent + open), and 0 is never unlimited", () => {
    const out = compareMeasuredToQuotas({
      spend: [P, route("tenant-key", { settledMicros: 700n, openMicros: 300n })],
      customerBudgets: [
        { scope: "company", limit: 2_000n, spent: 700n, open: 300n },
        { scope: "project", limit: 1_000n, spent: 700n, open: 300n },
        { scope: "task", limit: 0n, spent: 0n, open: 0n },
      ],
    });
    expect(out.valid && out.budgets.map((b) => b.status)).toEqual(["within", "reached", "reached"]);
    expect(out.stops).toEqual([
      { reason: "project-budget", approval: "raise-or-terminate" },
      { reason: "task-budget", approval: "raise-or-terminate" },
    ]);
  });

  it("an unknown customer-key cost is never zero: the budget reads as a lower bound, as decideBudget allows priced calls", () => {
    const budgets = [{ scope: "agent" as const, limit: 1_000n, spent: 1n, open: 0n }];
    const out = compareMeasuredToQuotas({
      spend: [P, route("tenant-key", { settledMicros: 1n, unknownCostCalls: 1 })],
      customerBudgets: budgets,
    });
    expect(out.valid && out.budgets[0]).toMatchObject({ status: "within-lower-bound", approval: null });
    expect(out.stops).toEqual([]);
    expect(decideBudget(query({ agentId: "a" }, "5"), budgets)).toMatchObject({ decision: "allow" });
    expect(decideBudget(query({ agentId: "a" }, null), budgets)).toMatchObject({ decision: "stop", reason: "price-unknown" });
    const reached = compareMeasuredToQuotas({
      spend: [P, route("tenant-key", { unknownOpenCalls: 1 })],
      customerBudgets: [{ scope: "task", limit: 0n, spent: 0n, open: 0n }],
    });
    expect(reached.valid && reached.budgets[0].status).toBe("reached");
  });

  it("agrees with decideBudget below the limit: within means the next call that fits is allowed", () => {
    const budgets = [{ scope: "project" as const, limit: 1_000n, spent: 599n, open: 400n }];
    const cmp = compareMeasuredToQuotas({ spend: [P, route("tenant-key")], customerBudgets: budgets });
    expect(cmp.valid && cmp.budgets[0].status).toBe("within");
    expect(decideBudget(query({ projectId: "p" }, "1"), budgets)).toMatchObject({ decision: "allow" });
  });

  it("agrees with decideBudget at the limit: reached means the next priced call stops on the same scope", () => {
    const budgets = [{ scope: "project" as const, limit: 1_000n, spent: 600n, open: 400n }];
    const cmp = compareMeasuredToQuotas({
      spend: [P, route("tenant-key", { settledMicros: 600n, openMicros: 400n })],
      customerBudgets: budgets,
    });
    expect(cmp.valid && cmp.budgets[0].status).toBe("reached");
    expect(decideBudget(query({ projectId: "p" }, "1"), budgets)).toMatchObject({ decision: "stop", reason: "project-budget" });
  });

  it("one stop per scope, platform first, even with several budgets on the same scope", () => {
    const out = compareMeasuredToQuotas({
      spend: [route("platform", { settledMicros: 1n }), route("tenant-key")],
      customerBudgets: [
        { scope: "project", limit: 10n, spent: 10n, open: 0n },
        { scope: "project", limit: 5n, spent: 9n, open: 0n },
        { scope: "project", limit: 100n, spent: 9n, open: 0n },
      ],
    });
    expect(out.valid && out.budgets.map((b) => b.status)).toEqual(["reached", "reached", "within"]);
    expect(out.stops).toEqual([
      { reason: "platform-off", approval: "none" },
      { reason: "project-budget", approval: "raise-or-terminate" },
    ]);
  });

  it("consumes MetadataLedger totals directly as a route measurement", () => {
    const ledger = new MetadataLedger();
    ledger.reserve("a", "bind-a", { version: "budget-decision.v1", decision: "allow", reason: "no-budget", holdMicros: "500" });
    ledger.reserve("b", "bind-b", { version: "budget-decision.v1", decision: "allow", reason: "no-budget", holdMicros: "900" });
    ledger.settle({ version: "usage-report.v1", callId: "a", inputTokens: 1, outputTokens: 1, costMicros: "120" }, "bind-a");
    const out = compareMeasuredToQuotas({ spend: [P, { route: "tenant-key", ...ledger.totals() }] });
    expect(out.valid && out.routes?.[1]).toMatchObject({ measuredMicros: "1020", unknownCalls: 0 });
  });

  it.each([
    ["platform route not measured", { spend: [] }],
    ["platform route missing beside tenant", { spend: [route("tenant-key")] }],
    ["set budget without customer-key route", { spend: [P], customerBudgets: [{ scope: "company", limit: 1_000n, spent: 0n, open: 0n }] }],
    [
      "throwing getter",
      {
        get spend() {
          throw new Error("boom");
        },
      },
    ],
    ["task count quota", { spend: [P], quotas: { tasks: 10 } }],
    ["agent count field", { spend: [P, route("local", { agents: 3 } as never)] }],
    ["hosted threshold smuggled in", { hosted: { cpuMicros: 1, storedBytes: 1, notificationAttempts: 1, limit: 5 }, spend: [P] }],
    ["duplicate route", { spend: [P, P] }],
    ["negative spend", { spend: [P, route("tenant-key", { settledMicros: -1n })] }],
    ["number instead of bigint", { spend: [P, route("tenant-key", { settledMicros: 1 as never })] }],
    ["unknown route", { spend: [P, route("free")] }],
    ["unknown budget scope", { spend: [P], customerBudgets: [{ scope: "tenant", limit: 1n, spent: 0n, open: 0n }] }],
    ["content in input", { spend: [P], messages: ["hello"] }],
    ["not an object", null],
  ])("fails closed on invalid input: %s", (_label, input) => {
    expect(compareMeasuredToQuotas(input)).toEqual({
      version: "quota-comparison.v1",
      valid: false,
      stops: [{ reason: "invalid", approval: "none" }],
    });
  });

  it("what was not measured is said to be so, never zero, and stops nothing", () => {
    const out = compareMeasuredToQuotas({ hosted: { cpuMicros: null, storedBytes: 0, notificationAttempts: 2 }, spend: null });
    expect(out).toMatchObject({ valid: true, routes: null, budgets: [], stops: [] });
    expect(out.valid && out.hosted.map((h) => [h.measured, h.status])).toEqual([[null, "not-measured"], [0, "no-quota"], [2, "no-quota"]]);
    expect(compareMeasuredToQuotas({ spend: null, customerBudgets: [{ scope: "company", limit: 1n, spent: 0n, open: 0n }] }).valid).toBe(false);
  });

  it("a member's own key is the customer's money, and a budget row names its company", () => {
    const out = compareMeasuredToQuotas({
      spend: [P, route("tenant-key"), route("member-key", { settledMicros: 7n })],
      customerBudgets: [{ scope: "company", id: "co-1", limit: 10n, spent: 7n, open: 0n }],
    });
    expect(out.valid && out.routes?.[2]).toMatchObject({ route: "member-key", measuredMicros: "7", status: "customer-budgets" });
    expect(out.valid && out.budgets[0]).toMatchObject({ id: "co-1", status: "within" });
  });

  it("returns frozen results that callers cannot mutate", () => {
    for (const out of [compareMeasuredToQuotas(undefined), compareMeasuredToQuotas({ spend: [route("platform", { openMicros: 1n })] })]) {
      expect(Object.isFrozen(out)).toBe(true);
      expect(Object.isFrozen(out.stops)).toBe(true);
      expect(Object.isFrozen(out.stops[0])).toBe(true);
      if (out.valid) expect(Object.isFrozen(out.routes?.[0])).toBe(true);
    }
  });
});
