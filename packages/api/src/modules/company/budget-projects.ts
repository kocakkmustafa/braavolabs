/**
 * BRA-P1-06-N3 — GET /companies/:id/budget/projects (salt-okur; migration yok).
 *
 * "Proje" = pipeline (kurucu 2026-11-18). Bu ay (UTC) Run.costUsd pipeline bazında toplanır;
 * şirket aylık limiti (Company.config.monthlyBudgetUsd) yalnız şirket düzeyindedir, proje
 * bazlı limit yoktur. Para hesabı mikro-USD BigInt (summary/models-overview ile aynı yardımcılar).
 * KOD-04 (BRA-466): `unpricedRunCount` = runs that called a model or tool and have no cost (their spend is
 * in no sum here), `budget.limitReadable` = false when the stored limit does not parse, and `ledger` = the
 * whole spend with the company and tenant limits (budget-ledger.ts; null when it could not be read).
 * Bu ay koşusu olmayan pipeline listelenmez. Okuma erişimi /summary ile aynı (router-wide authMiddleware).
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { budgetLedger, companyLimit, monthOf, type BudgetLedger } from "./budget-ledger";
import { computeBudgetStatus, parseMonthlyBudget, type BudgetStatus } from "./budget";
import { monthStartUtc, toMicro, microToText } from "./models-overview";

export const MAX_BUDGET_PROJECTS = 200;

export interface ProjectBudgetRow {
  pipelineId: string;
  name: string;
  runCount: number;
  unpricedRunCount: number;
  spentUsd: string | null;
  sharePct: number | null;
  lastRunAt: string | null;
}

export interface ProjectBudgetView {
  companyId: string;
  month: string;
  budget: BudgetStatus & { limitReadable: boolean };
  ledger: BudgetLedger | null;
  /** Over every project, also those beyond the row limit. */
  unpricedRunCount: number;
  totalSpentUsd: string | null;
  projects: ProjectBudgetRow[];
  truncated?: true;
}

/** Pipeline başına ham toplama satırı (groupBy çıktısının sadeleştirilmişi). */
export interface PipelineRunGroup {
  pipelineId: string;
  runCount: number;
  unpricedRunCount?: number;
  /** Decimal/string/number ya da hiç maliyetli koşu yoksa null. */
  costSum: unknown;
  lastRunAt: Date | null;
}

/** Saf: gruplar + adlar -> sıralı, oranlı, sınırlı satırlar. DB/IO yok. */
export function aggregateProjects(
  groups: PipelineRunGroup[],
  names: Map<string, string>,
  limit: number = MAX_BUDGET_PROJECTS,
): { totalSpentUsd: string | null; projects: ProjectBudgetRow[]; truncated: boolean } {
  let totalMicro = 0n;
  let anyCost = false;
  const rows = groups.map((g) => {
    const has = g.costSum !== null && g.costSum !== undefined;
    const micro = has ? toMicro(g.costSum) : 0n;
    if (has) {
      totalMicro += micro;
      anyCost = true;
    }
    return { g, has, micro, name: names.get(g.pipelineId) ?? "" };
  });

  rows.sort((a, b) => {
    if (a.micro !== b.micro) return a.micro > b.micro ? -1 : 1;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.g.pipelineId < b.g.pipelineId ? -1 : a.g.pipelineId > b.g.pipelineId ? 1 : 0;
  });

  const projects: ProjectBudgetRow[] = rows.slice(0, limit).map(({ g, has, micro, name }) => ({
    pipelineId: g.pipelineId,
    name,
    runCount: g.runCount,
    unpricedRunCount: g.unpricedRunCount ?? 0,
    spentUsd: has ? microToText(micro) : null,
    // yüzde*100 = micro*10000/total, tam sayı bölme (aşağı); toplam 0 ise null
    sharePct: has && totalMicro > 0n ? Number((micro * 10_000n) / totalMicro) / 100 : null,
    lastRunAt: g.lastRunAt ? g.lastRunAt.toISOString() : null,
  }));

  return {
    totalSpentUsd: anyCost ? microToText(totalMicro) : null,
    projects,
    truncated: rows.length > limit,
  };
}

export async function buildProjectBudget(
  tenantId: string,
  companyId: string,
  companyConfig: unknown,
  now: Date = new Date(),
): Promise<ProjectBudgetView> {
  const from = monthStartUtc(now);
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));

  // Tek groupBy (N+1 yok); kiracı kapsamı summary.ts ile aynı.
  const where = { pipeline: { companyId, company: { tenantId } }, createdAt: { gte: from, lt: to } };
  const grouped = await prisma.run.groupBy({
    by: ["pipelineId"],
    where,
    _count: { _all: true, costUsd: true },
    _sum: { costUsd: true },
    _max: { createdAt: true },
  });
  // A run without a cost that never reached a step called nothing; every other one spent an unknown amount.
  const unpriced = new Map(grouped.some((g) => g._count._all > g._count.costUsd)
    ? (await prisma.run.groupBy({ by: ["pipelineId"], where: { ...where, costUsd: null, steps: { some: {} } }, _count: { _all: true } }))
        .map((g) => [g.pipelineId, g._count._all] as [string, number])
    : []);
  const pipelines = grouped.length
    ? await prisma.pipeline.findMany({
        where: { id: { in: grouped.map((g) => g.pipelineId) }, companyId, company: { tenantId } },
        select: { id: true, name: true },
      })
    : [];
  const names = new Map(pipelines.map((p) => [p.id, p.name] as [string, string]));

  const agg = aggregateProjects(
    grouped.map((g) => ({
      pipelineId: g.pipelineId,
      runCount: g._count._all,
      unpricedRunCount: unpriced.get(g.pipelineId) ?? 0,
      costSum: g._sum.costUsd,
      lastRunAt: g._max.createdAt,
    })),
    names,
  );

  const ledger = await budgetLedger({ tenantId, companyId }, now).catch((err: unknown) => {
    logger.warn({ err, companyId }, "Budget ledger could not be read");
    return null;
  });

  return {
    companyId,
    month: monthOf(from),
    budget: {
      ...computeBudgetStatus(
        parseMonthlyBudget(companyConfig),
        agg.totalSpentUsd === null ? null : Number(agg.totalSpentUsd),
      ),
      limitReadable: companyLimit(companyConfig).limitReadable,
    },
    ledger,
    unpricedRunCount: [...unpriced.values()].reduce((sum, n) => sum + n, 0),
    totalSpentUsd: agg.totalSpentUsd,
    projects: agg.projects,
    ...(agg.truncated ? { truncated: true as const } : {}),
  };
}
