import { describe, it, expect, vi, beforeEach } from "vitest";

// The forecast sums in the database: two Run aggregates, two raw grouped
// queries (per-day cost, per-tool cost) and the tenant budget. Mock the client
// before importing the module under test.
const rawQuery = vi.fn();
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { aggregate: vi.fn() },
    tenant: { findUnique: vi.fn() },
  },
  // Same shape as the real helper: hands the callback a transaction client.
  tenantTx: vi.fn((fn: (tx: unknown) => unknown) => fn({ $queryRaw: rawQuery })),
}));

import { computeSpendForecast } from "../forecast";
import { prisma, tenantTx } from "../../../lib/db";

const mockedAggregate = prisma.run.aggregate as unknown as ReturnType<typeof vi.fn>;
const mockedTenantFindUnique = prisma.tenant.findUnique as unknown as ReturnType<typeof vi.fn>;
const mockedTenantTx = tenantTx as unknown as ReturnType<typeof vi.fn>;

const TENANT = "t-1";

/** First raw query = per-day rows, second = per-tool rows (call order in forecast.ts). */
function givenDatabase(opts: {
  monthSum?: string | null;
  windowSum?: string | null;
  days?: Array<{ day: string; cost: number }>;
  tools?: Array<{ toolName: string; costUsd: number; callCount: number }>;
  budget?: string | null;
}) {
  mockedAggregate
    .mockResolvedValueOnce({ _sum: { costUsd: opts.monthSum ?? null } })
    .mockResolvedValueOnce({ _sum: { costUsd: opts.windowSum ?? opts.monthSum ?? null } });
  rawQuery.mockResolvedValueOnce(opts.days ?? []).mockResolvedValueOnce(opts.tools ?? []);
  mockedTenantFindUnique.mockResolvedValue({ monthlyBudgetUsd: opts.budget ?? null });
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

beforeEach(() => {
  vi.clearAllMocks();
  rawQuery.mockReset();
  mockedAggregate.mockReset();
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

  it("never loads run rows: only aggregates and grouped queries, all tenant-scoped", async () => {
    givenDatabase({ monthSum: "1", budget: null });

    await computeSpendForecast(TENANT);
    expect(mockedAggregate).toHaveBeenCalledTimes(2);
    for (const call of mockedAggregate.mock.calls) {
      expect(call[0].where.pipeline).toEqual({ company: { tenantId: TENANT } });
      expect(call[0]._sum).toEqual({ costUsd: true });
    }
    expect(mockedTenantTx).toHaveBeenCalledTimes(2);
    expect(rawQuery).toHaveBeenCalledTimes(2);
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
