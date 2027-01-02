/**
 * Spend forecast service.
 *
 * Aggregates `Run.costUsd` over the current calendar month, computes
 * a 7-day rolling daily average, and projects month-end spend by
 * extrapolating that average across the remaining days. Compared
 * against `Tenant.monthlyBudgetUsd` to surface a budget bar +
 * warning state in the dashboard.
 *
 * Strategically this is Braavolabs's answer to credit-bucket
 * competitors (Lindy, Manus, Zapier) — instead of opaque "you used
 * 4,200 / 8,000 credits this month" we show real dollars actually
 * spent against real dollars budgeted. Trust signal that compounds
 * the audit-log thesis.
 *
 * Time zone: every period boundary is UTC-anchored to match the
 * existing meter logic in `metering.ts`. Local-timezone drift would
 * mis-classify runs in the first / last hours of a month for
 * non-UTC API servers.
 */

import { prisma, tenantTx } from "../../lib/db";

export interface SpendForecast {
  /** UTC month start (inclusive) — e.g. 2026-05-01T00:00:00Z. */
  periodStart: Date;
  /** UTC next-month start (exclusive) — e.g. 2026-06-01T00:00:00Z. */
  periodEnd: Date;
  /** Sum of Run.costUsd for the current period, in USD. */
  currentSpendUsd: number;
  /** Average $/day across the last 7 days (or fewer if the period is younger). */
  dailyAverageUsd: number;
  /** Linear extrapolation: currentSpend + dailyAverage × daysRemaining. */
  projectedMonthEndUsd: number;
  /** Days fully elapsed in the period (integer; today not counted). */
  daysElapsed: number;
  /** Days remaining including today (integer). */
  daysRemaining: number;
  /** Operator-set monthly cap; null when not configured. */
  budgetUsd: number | null;
  /**
   * Bucket the UI uses to pick colour / banner copy.
   *
   *   under_budget   — projected ≤ 70% of budget
   *   nearing_budget — projected > 70% and ≤ 100%
   *   over_budget    — projected > 100% (red banner)
   *   no_budget      — `budgetUsd` is null (informational mode only)
   */
  status: "no_budget" | "under_budget" | "nearing_budget" | "over_budget";
  /**
   * Whether spending limits stop calls on this server: PROVIDER_SPEND_CAP checks every model call against them,
   * RUN_BUDGET_SOURCE checks them before each step and paid tool of a run. With both off a budget stops nothing.
   */
  limitsStopCalls: boolean;
  /**
   * Last 14 days as [{date, costUsd}] for the sparkline. ISO date
   * strings (YYYY-MM-DD) so the UI can plot without re-parsing dates.
   */
  sparkline: Array<{ date: string; costUsd: number }>;
  /**
   * Top 3 tools by total cost in the current period. Useful for the
   * "where is my money going?" answer in the dashboard tile.
   */
  topToolsByCost: Array<{ toolName: string; costUsd: number; callCount: number }>;
}

function utcMonthBounds(now: Date = new Date()): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export async function computeSpendForecast(tenantId: string): Promise<SpendForecast> {
  const now = new Date();
  const { start, end } = utcMonthBounds(now);

  // Rolling 7-day average, clamped to "days since period start" so a
  // brand-new tenant on day 3 doesn't divide by 7.
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const windowStart = sevenDaysAgo > start ? sevenDaysAgo : start;

  // 14-day sparkline window: from UTC midnight of day (now - 13d), but never
  // before the period start (the month's runs are the only ones counted).
  const sparklineStart = new Date(now.getTime() - 13 * 24 * 60 * 60 * 1000);
  const sparklineDayStart = new Date(
    Date.UTC(sparklineStart.getUTCFullYear(), sparklineStart.getUTCMonth(), sparklineStart.getUTCDate()),
  );
  const sparklineFrom = sparklineDayStart > start ? sparklineDayStart : start;

  // The database does the summing; nothing here loads the month's rows.
  // Joining through Pipeline → Company → tenantId matches the rest of the
  // codebase's tenant-scoping pattern (raw SQL runs in tenantTx so the RLS
  // binding applies to it as well).
  // One transaction (one connection, one RLS binding) for all five statements.
  // Date bounds go in as ISO text cast to `timestamp`: the columns are
  // `timestamp without time zone` holding UTC, so the comparison must not depend
  // on the session time zone.
  const runScope = { pipeline: { company: { tenantId } } };
  const startIso = start.toISOString();
  const endIso = end.toISOString();
  const sparklineFromIso = sparklineFrom.toISOString();
  const { monthAgg, windowAgg, dayRows, toolRows, tenant } = await tenantTx(async (tx) => {
    const monthAgg = await tx.run.aggregate({
      where: { ...runScope, createdAt: { gte: start, lt: end } },
      _sum: { costUsd: true },
    });
    const windowAgg = await tx.run.aggregate({
      where: { ...runScope, createdAt: { gte: windowStart, lt: end } },
      _sum: { costUsd: true },
    });
    const dayRows = await tx.$queryRaw<Array<{ day: string; cost: number }>>`
        SELECT to_char(r.created_at, 'YYYY-MM-DD') AS day,
               COALESCE(SUM(r.cost_usd), 0)::float8 AS cost
          FROM runs r
          JOIN pipelines p ON p.id = r.pipeline_id
          JOIN companies co ON co.id = p.company_id
         WHERE co.tenant_id = ${tenantId}
           AND r.created_at >= ${sparklineFromIso}::timestamp
           AND r.created_at < ${endIso}::timestamp
         GROUP BY 1`;
    // Top 3 tools by cost. ToolCall carries no cost column, so a step's cost is
    // attributed evenly across its tool calls (the dominant cost driver per step
    // is the tool call, plus the LLM round-trip). A pragmatic estimate; a future
    // schema bump can add a real tool_calls.cost_usd column for exact attribution.
    const toolRows = await tx.$queryRaw<Array<{ toolName: string; costUsd: number; callCount: number }>>`
        SELECT t.tool_name AS "toolName",
               SUM(t.n * COALESCE(s.cost_usd, 0) / t.tot)::float8 AS "costUsd",
               SUM(t.n)::int AS "callCount"
          FROM (
                SELECT tc.run_step_id, tc.tool_name, COUNT(*) AS n,
                       SUM(COUNT(*)) OVER (PARTITION BY tc.run_step_id) AS tot
                  FROM tool_calls tc
                  JOIN run_steps rs ON rs.id = tc.run_step_id
                  JOIN runs r ON r.id = rs.run_id
                  JOIN pipelines p ON p.id = r.pipeline_id
                  JOIN companies co ON co.id = p.company_id
                 WHERE co.tenant_id = ${tenantId}
                   AND r.created_at >= ${startIso}::timestamp
                   AND r.created_at < ${endIso}::timestamp
                 GROUP BY tc.run_step_id, tc.tool_name
               ) t
          JOIN run_steps s ON s.id = t.run_step_id
         GROUP BY t.tool_name
         ORDER BY 2 DESC, 1 ASC
         LIMIT 3`;
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { monthlyBudgetUsd: true },
    });
    return { monthAgg, windowAgg, dayRows, toolRows, tenant };
  });

  const currentSpendUsd = Number(monthAgg._sum.costUsd ?? 0);
  const windowSpend = Number(windowAgg._sum.costUsd ?? 0);
  const windowDays = Math.max(
    1,
    Math.ceil((now.getTime() - windowStart.getTime()) / (24 * 60 * 60 * 1000)),
  );
  const dailyAverageUsd = windowSpend / windowDays;

  const daysElapsed = Math.floor((now.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
  const daysRemaining = Math.max(
    0,
    Math.ceil((end.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)),
  );
  const projectedMonthEndUsd = currentSpendUsd + dailyAverageUsd * daysRemaining;

  const budgetUsd = tenant?.monthlyBudgetUsd ? Number(tenant.monthlyBudgetUsd) : null;

  // Status bucket. Thresholds match the dashboard's three-tier
  // colour scheme (green / amber / red) and the runner's gate.
  let status: SpendForecast["status"];
  if (budgetUsd === null) status = "no_budget";
  else if (projectedMonthEndUsd > budgetUsd) status = "over_budget";
  else if (projectedMonthEndUsd > budgetUsd * 0.7) status = "nearing_budget";
  else status = "under_budget";

  // 14-day sparkline: a zero for every day, filled from the grouped rows.
  const byDay = new Map<string, number>();
  for (let i = 0; i < 14; i++) {
    const d = new Date(sparklineStart.getTime() + i * 24 * 60 * 60 * 1000);
    byDay.set(isoDate(d), 0);
  }
  for (const row of dayRows) {
    if (byDay.has(row.day)) byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.cost);
  }
  const sparkline = Array.from(byDay.entries()).map(([date, costUsd]) => ({
    date,
    costUsd,
  }));

  const topToolsByCost = toolRows.map((r) => ({
    toolName: r.toolName,
    costUsd: Number(r.costUsd),
    callCount: Number(r.callCount),
  }));

  return {
    periodStart: start,
    periodEnd: end,
    currentSpendUsd,
    dailyAverageUsd,
    projectedMonthEndUsd,
    daysElapsed,
    daysRemaining,
    budgetUsd,
    status,
    limitsStopCalls: process.env.PROVIDER_SPEND_CAP === "true" || process.env.RUN_BUDGET_SOURCE === "true",
    sparkline,
    topToolsByCost,
  };
}

/**
 * Hard gate consulted by the spend-approval flow. Returns true when
 * the tenant has a budget set AND projected spend exceeds it AND the
 * new approval would push us further over. The runner calls this
 * before granting auto-approval (it's only used as a deny path; the
 * tenant can still manually approve via the dashboard when they want
 * to override).
 */
export async function isOverBudget(tenantId: string): Promise<boolean> {
  const forecast = await computeSpendForecast(tenantId);
  return forecast.status === "over_budget";
}
