/**
 * KOD-04 (BRA-466): what an executor outside the platform (the CLI's pull request repair) needs to
 * decide whether another paid call fits: every monthly limit of the call with its whole spend, read by
 * the rule the platform's own check uses (modules/jobs/goal-budget-check.ts): runs, steps, open and
 * settled holds, plus what executors with their own key reported. Read-only, one snapshot.
 *
 * A stored limit that does not parse is `limitReadable: false`, never "no limit". `unknownCostCalls`
 * are reports of the month without a known cost, tenant-wide: they are in no `spentUsd`.
 * Not counted, as in the platform's own check: research and compare calls outside a run.
 */
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { clientUsage } from "../../lib/usage-report-store";
import { platformExposure } from "../jobs/goal-budget-check";
import { authorizedAgentLimit } from "../spend-cap/scope-limits";
import { BUDGET_CONFIG_KEY, validateBudgetInput } from "./budget";
import { microToText, monthStartUtc } from "./models-overview";

export interface LedgerLine {
  limitReadable: boolean;
  /** Null: no limit, or not readable. */
  limitUsd: number | null;
  /** Platform spend and open holds plus reported client spend of the month, six decimals. */
  spentUsd: string;
}

export interface BudgetLedger {
  version: "budget-ledger-v1";
  month: string;
  company: LedgerLine;
  tenant: LedgerLine;
  agent?: LedgerLine;
  unknownCostCalls: number;
}

type Limit = Pick<LedgerLine, "limitReadable" | "limitUsd">;
const UNREADABLE: Limit = { limitReadable: false, limitUsd: null };

/** The stored value by the validator of every budget. Absent or null is "no limit"; anything refused is not readable. */
function limitOf(stored: unknown): Limit {
  if (stored === undefined || stored === null) return { limitReadable: true, limitUsd: null };
  const parsed = validateBudgetInput(stored);
  return parsed.ok ? { limitReadable: true, limitUsd: parsed.value } : UNREADABLE;
}

/** The company's stored limit, saying whether it could be read. A config that is no object cannot be. */
export function companyLimit(config: unknown): Limit {
  if (config === null || config === undefined) return limitOf(null);
  if (typeof config !== "object" || Array.isArray(config)) return UNREADABLE;
  return limitOf(Object.prototype.hasOwnProperty.call(config, BUDGET_CONFIG_KEY)
    ? (config as Record<string, unknown>)[BUDGET_CONFIG_KEY] : null);
}

export const monthOf = (start: Date): string =>
  `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`;

type Scope = { tenantId: string; companyId: string; agentId?: string };

/** Null when the company (or the named agent in it) is not in the tenant. */
export async function readBudgetLedger(tx: Prisma.TransactionClient, scope: Scope, now = new Date()): Promise<BudgetLedger | null> {
  const { tenantId, companyId, agentId } = scope;
  const start = monthStartUtc(now);
  const company = await tx.company.findFirst({ where: { id: companyId, tenantId },
    select: { config: true, tenant: { select: { monthlyBudgetUsd: true } } } });
  if (!company) return null;
  if (agentId && !await tx.agent.findFirst({ where: { id: agentId, companyId, company: { tenantId } }, select: { id: true } })) return null;
  const client = await clientUsage(tx, tenantId, { companyId, projectId: "", agentId: agentId ?? "", runId: "" }, start);
  const line = (limit: Limit, platform: bigint, reported: bigint): LedgerLine => ({ ...limit, spentUsd: microToText(platform + reported) });
  const tenantLimit = company.tenant.monthlyBudgetUsd;
  const ledger: BudgetLedger = {
    version: "budget-ledger-v1",
    month: monthOf(start),
    company: line(companyLimit(company.config), await platformExposure(tx, tenantId, companyId, start), client.company),
    tenant: line(limitOf(tenantLimit === null ? null : Number(tenantLimit)), await platformExposure(tx, tenantId, null, start), client.tenant),
    unknownCostCalls: client.unknownCostCalls,
  };
  if (agentId) {
    // The limit counts only when its authorized setter wrote it, as in the spend store.
    const limit = await authorizedAgentLimit(tx, { tenantId, agentId });
    ledger.agent = line(limit === false ? UNREADABLE : { limitReadable: true, limitUsd: limit === null ? null : Number(limit) / 1e6 },
      await platformExposure(tx, tenantId, companyId, start, agentId), client.agent);
  }
  return ledger;
}

/** One repeatable-read snapshot, so a hold that settles meanwhile counts exactly once. */
export const budgetLedger = (scope: Scope, now = new Date()): Promise<BudgetLedger | null> =>
  tenantTx(tx => readBudgetLedger(tx, scope, now), { isolationLevel: "RepeatableRead" });
