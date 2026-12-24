/**
 * EK4-06 · Reads what was measured this UTC month and compares it with the quotas (resource-quotas.ts). Report only.
 * What was not measured is null, never zero: hosted use without a row, and all spend while PROVIDER_SPEND_CAP is off
 * (nothing takes a hold then). Run costs from before the spend store are not part of it: they belong to no key route.
 */
import type { Prisma } from "@prisma/client";
import { parseMonthlyBudget } from "../modules/company/budget";
import { monthStart } from "../modules/digest/digest-limit";
import { budgetMicros } from "../modules/spend-cap/scope-limits";
import { compareMeasuredToQuotas } from "./resource-quotas";
import { clientUsage } from "./usage-report-store";

type Tx = Prisma.TransactionClient;
type Sum = { settledMicros: bigint; openMicros: bigint };

/** Provider holds of runs: open ones at their worst case, settled ones of this month. */
async function holds(tx: Tx, where: { tenantId: string; payer?: string; companyId?: string }, start: Date): Promise<Sum> {
  const open = await tx.spendHold.aggregate({ where: { ...where, state: "open" }, _sum: { maximum: true } });
  const settled = await tx.spendHold.aggregate({ where: { ...where, state: "settled", closedAt: { gte: start } }, _sum: { actual: true } });
  return { settledMicros: settled._sum.actual ?? 0n, openMicros: open._sum.maximum ?? 0n };
}

async function readSpend(tx: Tx, tenantId: string, start: Date) {
  const ids = (companyId: string) => ({ companyId, projectId: "", agentId: "", runId: "" });
  const route = async (payer: string) => ({ ...await holds(tx, { tenantId, payer }, start), unknownCostCalls: 0, unknownOpenCalls: 0 });
  const [platform, member, tenant] = [await route("platform"), await route("member"), await route("tenant")];
  // Calls the customer's own apps made and reported, and their open holds (counted at the worst case).
  const client = await clientUsage(tx, tenantId, ids(""), start);
  const companies = await tx.company.findMany({ where: { tenantId }, orderBy: { id: "asc" }, select: { id: true, config: true } });
  const customerBudgets = [];
  for (const { id, config } of companies) {
    const limit = parseMonthlyBudget(config);
    if (limit === null) continue; // no budget = no limit, nothing to compare
    const own = await holds(tx, { tenantId, companyId: id }, start);
    customerBudgets.push({ scope: "company" as const, id, limit: budgetMicros(limit),
      spent: own.settledMicros + (await clientUsage(tx, tenantId, ids(id), start)).company, open: own.openMicros });
  }
  return { customerBudgets, spend: [
    { route: "platform", ...platform },
    { route: "tenant-key", ...tenant, settledMicros: tenant.settledMicros + client.tenant, unknownCostCalls: client.unknownCostCalls },
    { route: "member-key", ...member },
  ] };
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
  const spend = process.env.PROVIDER_SPEND_CAP === "true" ? await readSpend(tx, tenantId, start) : { spend: null };
  return {
    version: "quota-report.v1" as const,
    since: start.toISOString().slice(0, 10),
    storedOn: hosted.storedOn,
    comparison: compareMeasuredToQuotas({ hosted: hosted.usage, ...spend }),
  };
}
