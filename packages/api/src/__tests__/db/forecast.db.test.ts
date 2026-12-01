/**
 * BRA-177 — spend forecast on a REAL Postgres (CI runs a PostgreSQL 16 service).
 * Skips unless TEST_DATABASE_URL is set (see db-harness.ts).
 *
 * BRA-121 moved the month/window sums and the per-day and per-tool groupings into the
 * database. The unit tests mock the transaction client and so never run that SQL. This
 * suite seeds known rows (UTC instants on the period, window and sparkline boundaries,
 * a NULL cost, another tenant's rows) and checks `computeSpendForecast` against an
 * independent reference computed in this file from the seed list (the old "load the
 * rows and sum them" method, in integer micro-dollars so no float rounding is involved).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;

const NOW = new Date("2026-12-15T10:30:00.000Z");
const MONTH_START = Date.parse("2026-12-01T00:00:00.000Z");
const MONTH_END = Date.parse("2027-01-01T00:00:00.000Z");
const WINDOW_START = NOW.getTime() - 7 * 24 * 3600 * 1000; // 2026-12-08T10:30:00.000Z
const SPARK_FROM = Date.parse("2026-12-02T00:00:00.000Z"); // UTC midnight of (now - 13 days)

interface SeedRun { at: string; micro: number | null; steps?: Array<{ micro: number | null; tools: string[] }> }

// Costs are written as decimal strings with 6 places (the column is Decimal(10,6)).
const dec = (micro: number | null) => (micro === null ? null : (micro / 1e6).toFixed(6));

const MAIN_RUNS: SeedRun[] = [
  { at: "2026-11-30T23:59:59.999Z", micro: 9_000_000 },                    // before the period: excluded everywhere
  { at: "2026-12-01T00:00:00.000Z", micro: 1_250_000 },                    // period start is inclusive
  { at: "2026-12-01T23:59:59.999Z", micro: 2_000_000 },                    // in the month, before the sparkline window
  { at: "2026-12-02T00:00:00.000Z", micro: 3_000_001 },                    // first instant of the sparkline window
  { at: "2026-12-08T10:29:59.999Z", micro: 4_000_000 },                    // 1 ms before the 7-day window
  { at: "2026-12-08T10:30:00.000Z", micro: 5_000_005 },                    // window start is inclusive
  { at: "2026-12-10T08:00:00.000Z", micro: null,                            // NULL cost counts as 0
    steps: [{ micro: 600_000, tools: ["alpha", "alpha", "beta"] }, { micro: 300_000, tools: ["gamma"] }] },
  { at: "2026-12-10T22:00:00.000Z", micro: 700_000,
    steps: [{ micro: 900_000, tools: ["beta", "beta", "beta"] }, { micro: null, tools: ["alpha"] }, { micro: 100_000, tools: [] }] },
  { at: "2026-12-15T10:29:00.000Z", micro: 1_111_111,
    steps: [{ micro: 450_000, tools: ["delta", "alpha"] }] },
  { at: "2026-12-31T23:59:59.999Z", micro: 2_500_000 },                   // later in the month: counted (no upper "now" bound)
  { at: "2027-01-01T00:00:00.000Z", micro: 8_000_000 },                    // next period start is exclusive
];
// Another tenant with big numbers: any scoping mistake shows up immediately.
const OTHER_RUNS: SeedRun[] = [
  { at: "2026-12-10T09:00:00.000Z", micro: 50_000_000, steps: [{ micro: 40_000_000, tools: ["alpha", "intruder"] }] },
];

async function seedRuns(db: PrismaClient, seed: Seed, runs: SeedRun[]): Promise<void> {
  for (const r of runs) {
    const run = await db.run.create({
      data: { id: randomUUID(), pipelineId: seed.pipelineId, status: "COMPLETED", tenantId: seed.tenantId, workspaceId: seed.companyId,
        createdAt: new Date(r.at), costUsd: dec(r.micro) },
    });
    let idx = 0;
    for (const s of r.steps ?? []) {
      const step = await db.runStep.create({
        data: { id: randomUUID(), runId: run.id, stepIndex: idx++, name: `s${idx}`, reasoning: "forecast db test", status: "COMPLETED", costUsd: dec(s.micro) },
      });
      for (const t of s.tools) await db.toolCall.create({ data: { id: randomUUID(), runStepId: step.id, toolName: t } });
    }
  }
}

/** Independent reference: what the old row-loading implementation would have summed. */
function reference(runs: SeedRun[]) {
  const at = (r: SeedRun) => Date.parse(r.at);
  const inMonth = runs.filter((r) => at(r) >= MONTH_START && at(r) < MONTH_END);
  const sum = (rs: SeedRun[]) => rs.reduce((a, r) => a + (r.micro ?? 0), 0);
  const month = sum(inMonth);
  const window = sum(runs.filter((r) => at(r) >= WINDOW_START && at(r) < MONTH_END));
  const days = new Map<string, number>();
  for (let i = 0; i < 14; i++) days.set(new Date(NOW.getTime() - 13 * 24 * 3600 * 1000 + i * 24 * 3600 * 1000).toISOString().slice(0, 10), 0);
  for (const r of runs.filter((x) => at(x) >= SPARK_FROM && at(x) < MONTH_END)) {
    const day = r.at.slice(0, 10);
    if (days.has(day)) days.set(day, days.get(day)! + (r.micro ?? 0));
  }
  // Tool cost: a step's cost is spread evenly over its tool calls.
  const tools = new Map<string, { micro: number; calls: number }>();
  for (const r of inMonth) {
    for (const s of r.steps ?? []) {
      const total = s.tools.length;
      for (const name of new Set(s.tools)) {
        const n = s.tools.filter((x) => x === name).length;
        const cur = tools.get(name) ?? { micro: 0, calls: 0 };
        cur.micro += ((s.micro ?? 0) * n) / total;
        cur.calls += n;
        tools.set(name, cur);
      }
    }
  }
  const topTools = [...tools.entries()].sort((a, b) => b[1].micro - a[1].micro || a[0].localeCompare(b[0])).slice(0, 3);
  return { month, window, days, topTools };
}

d("spend forecast against real PostgreSQL (BRA-177)", () => {
  let db: PrismaClient;
  let main: Seed;
  let other: Seed;
  let empty: Seed;
  let computeSpendForecast: typeof import("../../modules/billing/forecast").computeSpendForecast;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    main = await seedTenant(db, "fc-main");
    other = await seedTenant(db, "fc-other");
    empty = await seedTenant(db, "fc-empty");
    await seedRuns(db, main, MAIN_RUNS);
    await seedRuns(db, other, OTHER_RUNS);
    ({ computeSpendForecast } = await import("../../modules/billing/forecast"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(async () => {
    await dropTenants(db, [main.tenantId, other.tenantId, empty.tenantId]);
    await db.$disconnect();
  });

  // Only Date is faked: Prisma's pool and transaction timers must keep running.
  const forecastFor = (tenantId: string) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    return runWithTenant(tenantId, () => computeSpendForecast(tenantId));
  };

  it("month spend, 7-day window average and projection equal the row-by-row reference (boundaries inclusive/exclusive as written)", async () => {
    const ref = reference(MAIN_RUNS);
    const f = await forecastFor(main.tenantId);
    expect(Math.round(f.currentSpendUsd * 1e6)).toBe(ref.month);
    const windowDays = Math.max(1, Math.ceil((NOW.getTime() - WINDOW_START) / 86_400_000));
    expect(f.dailyAverageUsd).toBeCloseTo(ref.window / 1e6 / windowDays, 9);
    expect(f.projectedMonthEndUsd).toBeCloseTo(ref.month / 1e6 + (ref.window / 1e6 / windowDays) * f.daysRemaining, 9);
    expect(f.periodStart.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(f.periodEnd.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(f.daysElapsed).toBe(14);
    expect(f.daysRemaining).toBe(17);
  });

  it("the 14-day sparkline groups by UTC day and matches the reference day by day", async () => {
    const ref = reference(MAIN_RUNS);
    const f = await forecastFor(main.tenantId);
    expect(f.sparkline).toHaveLength(14);
    expect(f.sparkline.map((p) => p.date)).toEqual([...ref.days.keys()]);
    for (const p of f.sparkline) expect(Math.round(p.costUsd * 1e6)).toBe(ref.days.get(p.date));
    // The two boundary rows land on the right side of the window start.
    expect(f.sparkline.find((p) => p.date === "2026-12-01")).toBeUndefined();
    expect(Math.round(f.sparkline.find((p) => p.date === "2026-12-02")!.costUsd * 1e6)).toBe(3_000_001);
  });

  it("top tools: a step's cost is spread over its tool calls; ties by name; at most 3; other tenants excluded", async () => {
    const ref = reference(MAIN_RUNS);
    const f = await forecastFor(main.tenantId);
    expect(f.topToolsByCost.map((t) => t.toolName)).toEqual(ref.topTools.map(([name]) => name));
    expect(f.topToolsByCost).toHaveLength(3);
    f.topToolsByCost.forEach((t, i) => {
      expect(t.costUsd * 1e6).toBeCloseTo(ref.topTools[i]![1].micro, 3);
      expect(t.callCount).toBe(ref.topTools[i]![1].calls);
    });
    expect(f.topToolsByCost.some((t) => t.toolName === "intruder")).toBe(false);
  });

  it("another tenant's runs never leak in, and a tenant with no runs gets zeros", async () => {
    const f = await forecastFor(empty.tenantId);
    expect(f.currentSpendUsd).toBe(0);
    expect(f.dailyAverageUsd).toBe(0);
    expect(f.projectedMonthEndUsd).toBe(0);
    expect(f.sparkline).toHaveLength(14);
    expect(f.sparkline.every((p) => p.costUsd === 0)).toBe(true);
    expect(f.topToolsByCost).toEqual([]);
    expect(f.status).toBe("no_budget");
    const o = await forecastFor(other.tenantId);
    expect(Math.round(o.currentSpendUsd * 1e6)).toBe(50_000_000);
  });

  it("the timestamp bounds do not depend on the session time zone", async () => {
    // Same cast the forecast uses ($1::timestamp from ISO text) under two very different zones.
    const count = (zone: string) => db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
      const rows = await tx.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies co ON co.id = p.company_id
         WHERE co.tenant_id = ${main.tenantId}
           AND r.created_at >= ${"2026-12-01T00:00:00.000Z"}::timestamp AND r.created_at < ${"2027-01-01T00:00:00.000Z"}::timestamp`;
      return rows[0]!.n;
    });
    const utc = await count("UTC");
    expect(utc).toBe(MAIN_RUNS.filter((r) => Date.parse(r.at) >= MONTH_START && Date.parse(r.at) < MONTH_END).length);
    expect(await count("Pacific/Kiritimati")).toBe(utc); // UTC+14
    expect(await count("America/Los_Angeles")).toBe(utc);
  });
});
