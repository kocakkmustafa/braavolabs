/**
 * KOD-04 (BRA-466): what an executor outside the platform (the CLI's pull request repair) needs to
 * decide whether another paid call fits: every monthly limit of the call with its whole spend, read by
 * the rule the platform's own check uses (modules/jobs/goal-budget-check.ts): runs, steps, open and
 * settled holds, plus what executors with their own key reported. Read-only, one snapshot.
 *
 * A stored limit that does not parse is `limitReadable: false`, never "no limit". Two counts name spend that
 * is in no `spentUsd`: a line's `unpricedRuns` (see the function below) and `unknownCostCalls`, reports of
 * the month without a known cost, tenant-wide.
 * Not counted, as in the platform's own check: research and compare calls outside a run.
 */
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { clientUsage } from "../../lib/usage-report-store";
import { platformExposure } from "../jobs/goal-budget-check";
import { proposalPrefix } from "../run/anchor-run";
import { authorizedAgentLimit } from "../spend-cap/scope-limits";
import { BUDGET_CONFIG_KEY, validateBudgetInput } from "./budget";
import { microToText, monthStartUtc } from "./models-overview";

export interface LedgerLine {
  limitReadable: boolean;
  /** Null: no limit, or not readable. */
  limitUsd: number | null;
  /** Platform spend and open holds plus reported client spend of the month, six decimals. */
  spentUsd: string;
  /** Runs of the month that worked and have no cost: they spent an unknown amount. */
  unpricedRuns: number;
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

/** With more runs without a cost than this the ledger is not readable. */
const RUN_READ_CAP = 50_000;
const CHUNK = 5_000;

/**
 * Runs that reached a step and have no cost. Not counted: a `pca_` run (an action on a person's computer
 * calls no model), a run whose calls have holds, because those are in the spend already, and a run still in
 * its first step: a run's cost is written after each step, so it is as late as that of any later step.
 */
async function unpricedRuns(tx: Prisma.TransactionClient, tenantId: string, start: Date): Promise<{ companyId: string; agents: Set<string | null> }[]> {
  const runs = await tx.run.findMany({ take: RUN_READ_CAP + 1, orderBy: { id: "asc" },
    where: { createdAt: { gte: start }, costUsd: null, pipeline: { company: { tenantId } }, steps: { some: {} }, 
      NOT: [{ id: { startsWith: proposalPrefix } }, { status: "RUNNING", steps: { every: { status: "RUNNING" } } }] },
    select: { id: true, pipeline: { select: { companyId: true } }, steps: { distinct: ["agentId"], select: { agentId: true } } } });
  if (runs.length > RUN_READ_CAP) throw new Error("Too many runs without a cost");
  const held = new Set<string>();
  for (let i = 0; i < runs.length; i += CHUNK) {
    const found = await tx.spendHold.findMany({ distinct: ["runId"], select: { runId: true },
      where: { tenantId, runId: { in: runs.slice(i, i + CHUNK).map(r => r.id) }, state: { in: ["open", "settled"] } } });
    for (const { runId } of found) if (runId) held.add(runId);
  }
  return runs.filter(r => !held.has(r.id)).map(r => ({ companyId: r.pipeline.companyId, agents: new Set(r.steps.map(s => s.agentId)) }));
}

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
  const unpriced = await unpricedRuns(tx, tenantId, start);
  const inCompany = unpriced.filter(r => r.companyId === companyId);
  const line = (limit: Limit, platform: bigint, reported: bigint, runs: number): LedgerLine =>
    ({ ...limit, spentUsd: microToText(platform + reported), unpricedRuns: runs });
  const tenantLimit = company.tenant.monthlyBudgetUsd;
  const ledger: BudgetLedger = {
    version: "budget-ledger-v1",
    month: monthOf(start),
    company: line(companyLimit(company.config), await platformExposure(tx, tenantId, companyId, start), client.company, inCompany.length),
    tenant: line(limitOf(tenantLimit === null ? null : Number(tenantLimit)), await platformExposure(tx, tenantId, null, start), client.tenant, unpriced.length),
    unknownCostCalls: client.unknownCostCalls,
  };
  if (agentId) {
    // The limit counts only when its authorized setter wrote it, as in the spend store.
    const limit = await authorizedAgentLimit(tx, { tenantId, agentId });
    ledger.agent = line(limit === false ? UNREADABLE : { limitReadable: true, limitUsd: limit === null ? null : Number(limit) / 1e6 },
      await platformExposure(tx, tenantId, companyId, start, agentId), client.agent, inCompany.filter(r => r.agents.has(agentId)).length);
  }
  return ledger;
}

/** One repeatable-read snapshot, so a hold that settles meanwhile counts exactly once. */
export const budgetLedger = (scope: Scope, now = new Date()): Promise<BudgetLedger | null> =>
  tenantTx(tx => readBudgetLedger(tx, scope, now), { isolationLevel: "RepeatableRead" });
