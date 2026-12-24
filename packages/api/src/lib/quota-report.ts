/**
 * EK4-06 · Reads what was measured this UTC month and compares it with the quotas (resource-quotas.ts). Report only.
 * What was not measured is null, never zero: hosted use without a row, and all spend while PROVIDER_SPEND_CAP is off
 * (nothing takes a hold then). Run it in one snapshot (RepeatableRead).
 *
 * Budgets count like the enforcement does: run costs or holds, whichever is larger, plus the customer's own reported calls
 * and session holds. The payer routes hold only what the spend store and those reports know. Paid tools and the project
 * and agent budgets are not part of the report.
 */
import type { Prisma } from "@prisma/client";
import { monthStart } from "../modules/digest/digest-limit";
import { platformExposure } from "../modules/jobs/goal-budget-check";
import { UNPRICED_ACTION } from "../modules/run/receipt-coverage";
import { budgetMicros, parseBudget } from "../modules/spend-cap/scope-limits";
import { compareMeasuredToQuotas, type MeasuredBudget } from "./resource-quotas";
import { clientUsage } from "./usage-report-store";

type Tx = Prisma.TransactionClient;

/** Companies with a budget that one answer compares; each costs about 15 queries. The rest is counted in `companiesNotCompared`. */
export const COMPARED_COMPANIES = 100;

const companyBudget = (config: Prisma.JsonValue) =>
  parseBudget(config && typeof config === "object" && !Array.isArray(config) ? config.monthlyBudgetUsd : undefined);

/** Provider holds of one payer: open ones at their worst case (whatever month they began), settled ones of this month. */
async function holds(tx: Tx, tenantId: string, payer: string, start: Date) {
  const open = await tx.spendHold.aggregate({ where: { tenantId, payer, state: "open" }, _sum: { maximum: true } });
  const settled = await tx.spendHold.aggregate({ where: { tenantId, payer, state: "settled", closedAt: { gte: start } }, _sum: { actual: true } });
  return { settledMicros: settled._sum.actual ?? 0n, openMicros: open._sum.maximum ?? 0n, unknownCostCalls: 0, unknownOpenCalls: 0 };
}

async function readSpend(tx: Tx, tenantId: string, start: Date) {
  const ids = (companyId: string) => ({ companyId, projectId: "", agentId: "", runId: "" });
  const [platform, member, own] = [await holds(tx, tenantId, "platform", start), await holds(tx, tenantId, "member", start),
    await holds(tx, tenantId, "tenant", start)];
  const client = await clientUsage(tx, tenantId, ids(""), start);
  // A call of a run whose price is unknown names no payer. The platform pays for none, so it stands with the customer's own.
  const unpriced = await tx.activityLog.count({ where: { tenantId, action: UNPRICED_ACTION, createdAt: { gte: start } } });

  const customerBudgets: MeasuredBudget[] = [];
  const unreadableBudgets: { scope: "tenant" | "company"; id: string }[] = [];
  // `spent` holds the open part too: which of the two is larger is decided on the total.
  const compare = async (scope: "tenant" | "company", id: string, limit: number | null | false, clientMicros: () => Promise<bigint>) => {
    if (limit === false) unreadableBudgets.push({ scope, id }); // enforcement refuses every call under it
    else if (limit !== null) customerBudgets.push({ scope, id, limit: budgetMicros(limit), open: 0n,
      spent: await platformExposure(tx, tenantId, scope === "tenant" ? null : id, start) + await clientMicros() });
  };
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  await compare("tenant", tenantId, parseBudget(tenant.monthlyBudgetUsd === null ? null : Number(tenant.monthlyBudgetUsd)), async () => client.tenant);
  const companies = (await tx.company.findMany({ where: { tenantId, status: { not: "ARCHIVED" } }, orderBy: { id: "asc" }, select: { id: true, config: true } }))
    .map(c => ({ id: c.id, limit: companyBudget(c.config) })).filter(c => c.limit !== null);
  for (const { id, limit } of companies.slice(0, COMPARED_COMPANIES)) {
    await compare("company", id, limit, async () => (await clientUsage(tx, tenantId, ids(id), start)).company);
  }
  return {
    unreadableBudgets,
    companiesNotCompared: Math.max(0, companies.length - COMPARED_COMPANIES),
    customerBudgets,
    spend: [
      { route: "platform", ...platform },
      { route: "tenant-key", ...own, settledMicros: own.settledMicros + client.tenant, unknownCostCalls: client.unknownCostCalls + unpriced },
      { route: "member-key", ...member },
    ],
  };
}

async function readHosted(tx: Tx, tenantId: string, start: Date) {
  const rows = await tx.hostedUsage.findMany({ where: { tenantId, day: { gte: start } }, orderBy: { day: "asc" }, select: { metric: true, day: true, value: true } });
  const of = (metric: string) => rows.filter(r => r.metric === metric);
  const sum = (metric: string) => of(metric).length ? Number(of(metric).reduce((total, r) => total + r.value, 0n)) : null;
  const sample = of("stored_bytes").at(-1);
  return {
    usage: { cpuMicros: sum("cpu_micros"), storedBytes: sample ? Number(sample.value) : null, notificationAttempts: sum("notification_attempts") },
    storedOn: sample?.day.toISOString().slice(0, 10) ?? null,
  };
}

export async function quotaReport(tx: Tx, tenantId: string, now = new Date()) {
  const start = monthStart(now);
  const hosted = await readHosted(tx, tenantId, start);
  const { unreadableBudgets, companiesNotCompared, ...spend } = process.env.PROVIDER_SPEND_CAP === "true"
    ? await readSpend(tx, tenantId, start) : { spend: null, unreadableBudgets: [], companiesNotCompared: 0 };
  return {
    version: "quota-report.v1" as const,
    since: start.toISOString().slice(0, 10),
    storedOn: hosted.storedOn,
    unreadableBudgets,
    companiesNotCompared,
    comparison: compareMeasuredToQuotas({ hosted: hosted.usage, ...spend }),
  };
}
