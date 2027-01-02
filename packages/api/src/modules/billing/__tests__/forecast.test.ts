import { describe, it, expect, vi, beforeEach } from "vitest";

// The forecast sums in the database, inside ONE tenantTx: two Run aggregates, two
// raw grouped queries (per-day cost, per-tool cost) and the tenant budget. Mock the
// transaction client; the raw queries are told apart by their SQL text, not by order.
const aggregate = vi.fn();
const tenantFindUnique = vi.fn();
const pipelineFindMany = vi.fn(async (_args: unknown) => [] as Array<{ config: unknown }>);
const rawCalls: Array<{ sql: string; values: unknown[] }> = [];
let rawDays: Array<{ day: string; cost: number }> = [];
let rawTools: Array<{ toolName: string; costUsd: number; callCount: number }> = [];
const tx = {
  run: { aggregate: (...a: unknown[]) => aggregate(...a) },
  tenant: { findUnique: (...a: unknown[]) => tenantFindUnique(...a) },
  pipeline: { findMany: (args: unknown) => pipelineFindMany(args) },
  $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    rawCalls.push({ sql, values });
    return sql.includes("to_char") ? rawDays : rawTools;
  },
};
vi.mock("../../../lib/db", () => ({
  prisma: {},
  tenantTx: vi.fn((fn: (t: unknown) => unknown) => fn(tx)),
}));

import { computeSpendForecast } from "../forecast";
import { tenantTx } from "../../../lib/db";

const mockedTenantTx = tenantTx as unknown as ReturnType<typeof vi.fn>;
const TENANT = "t-1";

function givenDatabase(opts: {
  monthSum?: string | null;
  windowSum?: string | null;
  days?: Array<{ day: string; cost: number }>;
  tools?: Array<{ toolName: string; costUsd: number; callCount: number }>;
  budget?: string | null;
}) {
  // first aggregate = whole month, second = the rolling window (call order in forecast.ts)
  aggregate
    .mockResolvedValueOnce({ _sum: { costUsd: opts.monthSum ?? null } })
    .mockResolvedValueOnce({ _sum: { costUsd: opts.windowSum === undefined ? (opts.monthSum ?? null) : opts.windowSum } });
  rawDays = opts.days ?? [];
  rawTools = opts.tools ?? [];
  tenantFindUnique.mockResolvedValue({ monthlyBudgetUsd: opts.budget ?? null });
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

beforeEach(() => {
  vi.clearAllMocks();
  aggregate.mockReset();
  rawCalls.length = 0;
  rawDays = [];
  rawTools = [];
});

describe("computeSpendForecast", () => {
  it("returns no_budget when monthlyBudgetUsd is null", async () => {
    givenDatabase({ budget: null });

    const forecast = await computeSpendForecast(TENANT);
    expect(forecast.budgetUsd).toBeNull();
    expect(forecast.status).toBe("no_budget");
    expect(forecast.currentSpendUsd).toBe(0);
    expect(forecast.projectedMonthEndUsd).toBe(0);
  });

  it("buckets to under_budget when projection ≤ 70% of cap", async () => {
    givenDatabase({ monthSum: "15", windowSum: "15", budget: "1000" });

    const forecast = await computeSpendForecast(TENANT);
    expect(forecast.budgetUsd).toBe(1000);
    expect(forecast.currentSpendUsd).toBeCloseTo(15);
    expect(forecast.projectedMonthEndUsd).toBeLessThan(700);
    expect(forecast.status).toBe("under_budget");
  });

  it("flips to over_budget when projection exceeds the cap", async () => {
    // $1,400 spend in the window → daily average well above the $200 cap per month
    givenDatabase({ monthSum: "1400", windowSum: "1400", budget: "200" });

    const forecast = await computeSpendForecast(TENANT);
    expect(forecast.status).toBe("over_budget");
    expect(forecast.projectedMonthEndUsd).toBeGreaterThan(200);
  });

  it("projects from the WINDOW spend, not the month spend", async () => {
    // month 100 but nothing in the last 7 days: no run-rate, projection stays at the month spend
    givenDatabase({ monthSum: "100", windowSum: "0", budget: null });
    const idle = await computeSpendForecast(TENANT);
    expect(idle.currentSpendUsd).toBe(100);
    expect(idle.dailyAverageUsd).toBe(0);
    expect(idle.projectedMonthEndUsd).toBe(100);

    // month 100, all of it in the window: a positive run-rate lifts the projection
    givenDatabase({ monthSum: "100", windowSum: "100", budget: null });
    const busy = await computeSpendForecast(TENANT);
    expect(busy.dailyAverageUsd).toBeGreaterThan(0);
    expect(busy.projectedMonthEndUsd).toBeGreaterThanOrEqual(100);
  });

  it("never loads run rows: one transaction, aggregates and grouped queries, all tenant-scoped", async () => {
    givenDatabase({ monthSum: "1", budget: null });

    await computeSpendForecast(TENANT);
    expect(mockedTenantTx).toHaveBeenCalledTimes(1);
    expect(aggregate).toHaveBeenCalledTimes(2);
    for (const call of aggregate.mock.calls) {
      expect(call[0].where.pipeline).toEqual({ company: { tenantId: TENANT } });
      expect(call[0]._sum).toEqual({ costUsd: true });
    }
    expect(pipelineFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ company: { tenantId: TENANT } }) }));
    expect(rawCalls).toHaveLength(2);
    for (const call of rawCalls) {
      expect(call.sql).toContain("co.tenant_id = ?");
      expect(call.values).toContain(TENANT);
      // bounds are ISO text cast to timestamp (independent of the session time zone)
      expect(call.sql).toContain("::timestamp");
    }
  });

  it("produces a 14-day sparkline with the right cardinality", async () => {
    givenDatabase({ budget: null });

    const forecast = await computeSpendForecast(TENANT);
    expect(forecast.sparkline).toHaveLength(14);
    expect(forecast.sparkline.every((d) => typeof d.date === "string" && d.costUsd === 0)).toBe(true);
  });

  it("fills the sparkline from the per-day rows and ignores days outside the window", async () => {
    const now = new Date();
    const today = isoDay(now);
    const old = isoDay(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000));
    givenDatabase({
      monthSum: "12.5",
      days: [
        { day: today, cost: 12.5 },
        { day: old, cost: 99 },
      ],
      budget: null,
    });

    const forecast = await computeSpendForecast(TENANT);
    expect(forecast.sparkline.find((d) => d.date === today)?.costUsd).toBeCloseTo(12.5);
    expect(forecast.sparkline.some((d) => d.date === old)).toBe(false);
    expect(forecast.sparkline.reduce((s, d) => s + d.costUsd, 0)).toBeCloseTo(12.5);
  });

  it("returns the top 3 cost-driving tools from the grouped query as numbers", async () => {
    givenDatabase({
      tools: [
        { toolName: "search", costUsd: 1.25, callCount: 2 },
        { toolName: "ad_spend", costUsd: 0.2, callCount: 1 },
        { toolName: "email", costUsd: 0.25, callCount: 1 },
      ],
      budget: null,
    });

    const forecast = await computeSpendForecast(TENANT);
    expect(forecast.topToolsByCost).toHaveLength(3);
    expect(forecast.topToolsByCost[0].toolName).toBe("search");
    expect(forecast.topToolsByCost[0].costUsd).toBeCloseTo(1.25);
    expect(forecast.topToolsByCost[0].callCount).toBe(2);
  });

  it("uses UTC-anchored month bounds", async () => {
    givenDatabase({ budget: null });

    const forecast = await computeSpendForecast(TENANT);
    expect(forecast.periodStart.getUTCHours()).toBe(0);
    expect(forecast.periodStart.getUTCMinutes()).toBe(0);
    expect(forecast.periodStart.getUTCSeconds()).toBe(0);
    expect(forecast.periodStart.getUTCDate()).toBe(1);
  });
});
