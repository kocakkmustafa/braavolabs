/**
 * KOD-04 (BRA-466): what an executor outside the platform (the CLI's pull request repair) needs to
 * decide whether another paid call fits: every monthly limit of the call with its whole spend, read by
 * the rule the platform's own check uses (modules/jobs/goal-budget-check.ts): runs, steps, open and
 * settled holds, plus what executors with their own key reported. Read-only, one snapshot.
 *
 * Paid tools come on top, as in the monthly check of the run budgets: a step's cost may already hold one,
 * which then counts twice, never not at all. A paid connector call under the provider spend cap is in the platform spend already
 * (lib/uncovered-cost.ts) and does not come on top.
 *
 * A stored limit that does not parse is `limitReadable: false`, never "no limit". Two counts name spend that
 * is not known: a line's `unpricedRuns` (see `recordedRuns`) and `unknownCostCalls`, reports of the month
 * without a known cost, tenant-wide.
 * Not counted, as in the platform's own check: research and compare calls outside a run.
 */
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { clientUsage } from "../../lib/usage-report-store";
import { platformExposure } from "../jobs/goal-budget-check";
import { SPEND_ACTION } from "../approval/paid-spend";
import { proposalPrefix } from "../run/anchor-run";
import { UNPRICED_ACTION } from "../run/receipt-coverage";
import { applyRecords, mayInvolve, paidUnknown, RUN_BUDGET_ACTION, runEntry, takesPart, type RunLedger } from "../spend-cap/run-budget";
import { authorizedAgentLimit } from "../spend-cap/scope-limits";
import { BUDGET_CONFIG_KEY, validateBudgetInput } from "./budget";
import { microToText, monthStartUtc } from "./models-overview";

export interface LedgerLine {
  limitReadable: boolean;
  /** Null: no limit, or not readable. */
  limitUsd: number | null;
  /** Platform spend, open holds and paid tools plus reported client spend of the month, six decimals. */
  spentUsd: string;
  /** Runs that spent an unknown amount: no cost, a call of unknown price, or paid tools that cannot be added up. */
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

/** With more runs without a cost, or more spend records, than this the ledger is not readable. */
const RUN_READ_CAP = 50_000;
const CHUNK = 5_000;

/** Groups ids for `IN (...)` lists. */
const chunks = (ids: readonly string[]): string[][] =>
  Array.from({ length: Math.ceil(ids.length / CHUNK) }, (_, i) => ids.slice(i * CHUNK, (i + 1) * CHUNK));

/**
 * Runs that reached a step and have no cost. Not counted: a `pca_` run (an action on a person's computer
 * calls no model), a run whose calls have holds, because those are in the spend already, and a run still in
 * its first step: a run's cost is written after each step, so it is as late as that of any later step.
 */
async function costlessRuns(tx: Prisma.TransactionClient, tenantId: string, start: Date): Promise<string[]> {
  const runs = await tx.run.findMany({ take: RUN_READ_CAP + 1, orderBy: { id: "asc" },
    where: { createdAt: { gte: start }, costUsd: null, pipeline: { company: { tenantId } }, steps: { some: {} },
      NOT: [{ id: { startsWith: proposalPrefix } }, { status: "RUNNING", steps: { every: { status: "RUNNING" } } }] },
    select: { id: true } });
  if (runs.length > RUN_READ_CAP) throw new Error("Too many runs without a cost");
  const held = new Set<string>();
  for (const part of chunks(runs.map(r => r.id))) {
    const found = await tx.spendHold.findMany({ distinct: ["runId"], select: { runId: true },
      where: { tenantId, runId: { in: part }, state: { in: ["open", "settled"] } } });
    for (const { runId } of found) if (runId) held.add(runId);
  }
  return runs.map(r => r.id).filter(id => !held.has(id));
}

/**
 * Runs with money that is in no run cost or hold: paid tools of the month, and runs whose spend is not
 * known (no cost at all, a model call of unknown price this month, or paid tools that cannot be added up).
 * Records are dated and read as in the monthly check of the run budgets (spend-cap/run-budget.ts).
 */
async function recordedRuns(tx: Prisma.TransactionClient, tenantId: string, start: Date): Promise<RunLedger[]> {
  const month = { tenantId, resource: "run", createdAt: { gte: start } };
  const costless = new Set(await costlessRuns(tx, tenantId, start));
  const guessed = await tx.activityLog.groupBy({ by: ["resourceId"], orderBy: { resourceId: "asc" }, take: RUN_READ_CAP + 1,
    where: { ...month, action: UNPRICED_ACTION } });
  const paidRows = await tx.activityLog.findMany({ take: RUN_READ_CAP + 1, orderBy: { id: "asc" },
    where: { ...month, action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust] } },
    select: { id: true, action: true, resourceId: true, details: true } });
  if (guessed.length > RUN_READ_CAP || paidRows.length > RUN_READ_CAP) throw new Error("Too many spend records");
  const detail = (row: { details: unknown }) => (row.details ?? {}) as { ceiling?: unknown; spendId?: unknown };
  const counted = new Set(paidRows.filter(r => r.action === SPEND_ACTION.reserve && detail(r).ceiling === true).map(r => r.id));
  const tools = paidRows.filter(r => !counted.has(r.id) && !(r.action === SPEND_ACTION.adjust && counted.has(String(detail(r).spendId))));
  const records = new Map<string, { id: string; action: string; details: unknown }[]>();
  const add = (runId: string | null, row: { id: string; action: string; details: unknown }) => {
    if (runId === null) return;
    const own = records.get(runId);
    if (own) own.push(row); else records.set(runId, [row]);
  };
  for (const row of tools) add(row.resourceId, row);
  const paying = [...records.keys()];
  const paid = new Set(paying);
  for (const part of chunks(paying)) {
    for (const row of await tx.activityLog.findMany({ where: { tenantId, resource: "run", action: RUN_BUDGET_ACTION, resourceId: { in: part } },
      select: { id: true, action: true, resourceId: true, details: true } })) add(row.resourceId, row);
  }
  for (const { resourceId } of guessed) add(resourceId, { id: "", action: UNPRICED_ACTION, details: null });

  const ids = [...new Set([...costless, ...records.keys()])];
  const alive = new Map<string, RunLedger>();
  for (const part of chunks(ids)) {
    for (const r of await tx.run.findMany({ where: { id: { in: part }, pipeline: { company: { tenantId } } },
      select: { id: true, pipelineId: true, pipeline: { select: { companyId: true } }, steps: { distinct: ["agentId"], select: { agentId: true } } } }))
      alive.set(r.id, runEntry(r.pipeline.companyId, r.pipelineId, { agents: new Set(r.steps.map(s => s.agentId ?? "")) }));
  }
  // Deleting a run deletes no money. A hold of the month names its company; which agents took part is not known any more.
  for (const part of chunks(ids.filter(id => !alive.has(id)))) {
    for (const h of await tx.spendHold.findMany({ distinct: ["runId"], select: { runId: true, companyId: true, projectId: true },
      where: { tenantId, runId: { in: part }, OR: [{ state: "open" }, { state: "settled", closedAt: { gte: start } }] } }))
      alive.set(h.runId, runEntry(h.companyId, h.projectId, { agents: new Set([""]) }));
  }
  const found: RunLedger[] = [];
  for (const id of ids) {
    // Without one, its paid tools count for every company and agent. A call of unknown price alone is not seen, as in that check.
    const run = alive.get(id) ?? (paid.has(id) ? runEntry("", "", { orphan: true, agents: new Set([""]) }) : null);
    if (!run) continue;
    applyRecords(run, records.get(id) ?? [], { tenantId, runId: id });
    if (costless.has(id)) run.unpriced = true;
    found.push(run);
  }
  return found;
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
  const recorded = await recordedRuns(tx, tenantId, start);
  const inCompany = recorded.filter(r => r.orphan || r.companyId === companyId);
  const line = (limit: Limit, platform: bigint, reported: bigint, runs: RunLedger[], agent: string | null = null): LedgerLine => ({
    ...limit,
    spentUsd: microToText(platform + reported + runs.reduce((sum, r) => sum + (takesPart(r, agent) ? r.paid : 0n), 0n)),
    unpricedRuns: runs.filter(r => (r.unpriced && (agent === null || mayInvolve(r, agent))) || paidUnknown(r, agent)).length,
  });
  const tenantLimit = company.tenant.monthlyBudgetUsd;
  const ledger: BudgetLedger = {
    version: "budget-ledger-v1",
    month: monthOf(start),
    company: line(companyLimit(company.config), await platformExposure(tx, tenantId, companyId, start), client.company, inCompany),
    tenant: line(limitOf(tenantLimit === null ? null : Number(tenantLimit)), await platformExposure(tx, tenantId, null, start), client.tenant, recorded),
    unknownCostCalls: client.unknownCostCalls,
  };
  if (agentId) {
    // The limit counts only when its authorized setter wrote it, as in the spend store.
    const limit = await authorizedAgentLimit(tx, { tenantId, agentId });
    ledger.agent = line(limit === false ? UNREADABLE : { limitReadable: true, limitUsd: limit === null ? null : Number(limit) / 1e6 },
      await platformExposure(tx, tenantId, companyId, start, agentId), client.agent, inCompany, agentId);
  }
  return ledger;
}

/** One repeatable-read snapshot, so a hold that settles meanwhile counts exactly once. */
export const budgetLedger = (scope: Scope, now = new Date()): Promise<BudgetLedger | null> =>
  tenantTx(tx => readBudgetLedger(tx, scope, now), { isolationLevel: "RepeatableRead" });
