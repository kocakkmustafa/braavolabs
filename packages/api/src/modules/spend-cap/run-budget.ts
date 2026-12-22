// ENT-06 b (BRA-489): the source of `runs.budget_usd`. Design and gaps: run-budget.md.
//
// A paid tool call runs only inside its run's budget (paid-spend.ts), and an
// unset run budget refuses every paid call. Behind RUN_BUDGET_SOURCE (default
// OFF: nothing here is read or written) a run gets its budget at admission from
// the monthly limits an ADMIN set for its project and its agents
// (scope-limits.ts, audited setters only). Tenant and company limits and the
// job budget only narrow it. No project or agent limit that covers the whole
// run = no budget (paid calls stay refused, as today). A limit or a cost that
// cannot be read refuses the run; it is never guessed.
//
// Admissions of one tenant are serialized on its spend fence row, the lock the
// spend store takes, and a live run's whole budget counts as used. So the
// budgets handed out together never exceed the room of a limit. Runs without a
// budget are not held back by them (run-budget.md, known gaps).
import type { Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { clientUsage } from "../../lib/usage-report-store";
import { SPEND_ACTION, SPEND_READ_CAP, sumRecordedSpend } from "../approval/paid-spend";
import { validateBudgetInput } from "../company/budget";
import { decimalMicros, monthStart } from "../digest/digest-limit";
import type { JobBudget } from "../run/job-budget";
import { UNPRICED_ACTION } from "../run/receipt-coverage";
import { authorizedAgentLimit, authorizedScopeLimits, budgetMicros } from "./scope-limits";
import { SPEND_STOPPED, SPEND_STOPPED_STATUS } from "./spend-stop";

type Tx = Prisma.TransactionClient;
type Level = "tenant" | "company" | "project" | "agent";

export const RUN_BUDGET_ACTION = "run.budget";
export const RUN_BUDGET_UNREADABLE = "RUN_BUDGET_UNREADABLE";
/** Runs and ledger rows one admission reads; more counts as unreadable, never as a partial sum. */
export const RUN_READ_CAP = 10_000;
/** Bind variables per `IN (...)` list. */
const CHUNK = 5_000;
/** runs.budget_usd is NUMERIC(10,6). */
export const MAX_RUN_BUDGET_MICROS = 9_999_999_999n;
/** A run that may still spend: its whole budget counts as used. */
const LIVE = ["PENDING", "RUNNING", "WAITING_APPROVAL", "PAUSED"] as const;

export type RunBudget = Readonly<{ micros: bigint; agentIds: string[]; limits: { level: Level; id: string; room: bigint }[] }>;

export type RunBudgetInput = {
  tenantId: string;
  companyId: string;
  pipeline: { id: string; pipelineType: string; steps: unknown };
  jobBudget: JobBudget | null;
};

function unreadable(cause: string): AppError {
  return new AppError(409, "The run was not started: its budget cannot be read.", { cause }, RUN_BUDGET_UNREADABLE);
}

function exhausted(level: Level): AppError {
  return new AppError(SPEND_STOPPED_STATUS, "Spend limit reached", { scope: level }, SPEND_STOPPED);
}

type AgentRow = { id: string; name: string; role: string };

/**
 * Every agent the executor could pick for these steps (executor.ts: exact role
 * or name, then name without case, then loose). It takes the first match of an
 * unordered list, so all matches of the deciding tier count. `complete`
 * is false when a step has no matching agent. Pure.
 */
export function actingAgents(steps: unknown, agents: readonly AgentRow[]): { ids: string[]; complete: boolean } {
  const ids = new Set<string>();
  const list = Array.isArray(steps) ? steps : [];
  let complete = list.length > 0;
  for (const step of list) {
    const role = step && typeof step === "object" ? (step as { agentRole?: unknown }).agentRole : undefined;
    if (typeof role !== "string" || !role) { complete = false; continue; }
    const lower = role.toLowerCase();
    const tiers: ((a: AgentRow) => boolean)[] = [
      a => a.role === role || a.name === role,
      a => a.name.toLowerCase() === lower,
      a => a.role.toLowerCase().startsWith(lower) || lower.includes(a.name.toLowerCase()),
    ];
    const matches = tiers.map(t => agents.filter(t)).find(m => m.length > 0);
    if (!matches) { complete = false; continue; }
    for (const a of matches) ids.add(a.id);
  }
  return { ids: [...ids].sort(), complete };
}

const max = (...values: bigint[]) => values.reduce((a, b) => (b > a ? b : a), 0n);

/** NULL cost = nothing recorded. */
function cost(value: unknown): bigint {
  const micros = decimalMicros(value);
  if (micros === false) throw unreadable("cost_malformed");
  return micros ?? 0n;
}

type AgentShare = { steps: bigint; settled: bigint; open: bigint };
/** One run's money, per run and per agent. */
export type RunLedger = {
  companyId: string; projectId: string; live: boolean; budget: bigint | null;
  cost: bigint; paid: bigint; agents: Map<string, AgentShare>;
  /** Agents the run's budget was admitted for; null = unknown, so it counts for every agent. */
  admitted: readonly string[] | null;
  /** The run was deleted and only its paid tools are left: its scopes are unknown, so it counts for all of them. */
  orphan?: true;
  /** It made a model call of unknown price this month: its cost is a guess. */
  unpriced?: true;
};

/**
 * Money of one run that counts against one limit. Holds, step costs and the run
 * cost describe the same calls (largest wins); open holds and paid tools come on
 * top. The run cost may already contain a paid tool: it then counts twice, the
 * safe side paid-spend.ts takes too. Pure.
 */
export function runExposure(run: RunLedger, agentId: string | null): bigint {
  const shares = agentId === null ? [...run.agents.values()] : [run.agents.get(agentId)].filter(s => s !== undefined);
  const sum = (key: keyof AgentShare) => shares.reduce((total, s) => total + s[key], 0n);
  // Budget and paid tools are not split per agent: they count in full for each agent of the run.
  const mine = agentId === null || run.admitted === null || run.admitted.includes(agentId) || run.agents.has(agentId);
  const used = max(agentId === null ? run.cost : 0n, sum("steps"), sum("settled")) + sum("open") + (mine ? run.paid : 0n);
  return mine && run.live && run.budget !== null ? max(run.budget, used) : used;
}

/** Runs that count this month, with their money. `where` is the widest limited scope. */
async function readLedger(tx: Tx, tenantId: string, scope: { companyId?: string; projectId?: string }, start: Date): Promise<RunLedger[]> {
  const where: Prisma.RunWhereInput = {
    pipeline: { company: { tenantId }, ...(scope.companyId ? { companyId: scope.companyId } : {}) },
    ...(scope.projectId ? { pipelineId: scope.projectId } : {}),
    OR: [{ createdAt: { gte: start } }, { updatedAt: { gte: start } }, { completedAt: { gte: start } }, { status: { in: [...LIVE] } }],
  };
  const runs = await tx.run.findMany({
    where, take: RUN_READ_CAP + 1,
    select: { id: true, status: true, costUsd: true, budgetUsd: true, pipelineId: true, pipeline: { select: { companyId: true } } },
  });
  if (runs.length > RUN_READ_CAP) throw unreadable("too_many_runs");
  const ledger = new Map<string, RunLedger>();
  for (const r of runs) {
    ledger.set(r.id, {
      companyId: r.pipeline.companyId, projectId: r.pipelineId, live: (LIVE as readonly string[]).includes(r.status),
      budget: r.budgetUsd === null ? null : cost(r.budgetUsd), cost: cost(r.costUsd), paid: 0n, agents: new Map(), admitted: null,
    });
  }
  const share = (run: RunLedger, agentId: string) => {
    const found = run.agents.get(agentId) ?? { steps: 0n, settled: 0n, open: 0n };
    run.agents.set(agentId, found);
    return found;
  };
  // A step without an agent still belongs to its run ("" is never an agent id).
  for (const s of await tx.runStep.groupBy({ by: ["runId", "agentId"], where: { run: where }, _sum: { costUsd: true } })) {
    const run = ledger.get(s.runId);
    if (run) share(run, s.agentId ?? "").steps += cost(s._sum.costUsd);
  }
  // Same period rule as the spend store: open holds always, settled ones by their settlement month.
  const holds = await tx.spendHold.groupBy({
    by: ["runId", "agentId", "companyId", "projectId", "state"], _sum: { maximum: true, actual: true },
    where: { tenantId, ...(scope.companyId ? { companyId: scope.companyId } : {}), ...(scope.projectId ? { projectId: scope.projectId } : {}),
      OR: [{ state: "open" }, { state: "settled", closedAt: { gte: start } }] },
  });
  for (const h of holds) {
    // A late bill of an older or deleted run still counts in this month.
    const run = ledger.get(h.runId) ?? {
      companyId: h.companyId, projectId: h.projectId, live: false, budget: null, cost: 0n, paid: 0n, agents: new Map(), admitted: [],
    };
    ledger.set(h.runId, run);
    const s = share(run, h.agentId);
    if (h.state === "open") s.open += h._sum.maximum ?? 0n;
    else s.settled += h._sum.actual ?? 0n;
  }
  // Deleting a pipeline deletes its runs, not the money their paid tools spent this month.
  const paid = await tx.activityLog.groupBy({
    by: ["resourceId"], where: { tenantId, resource: "run", action: SPEND_ACTION.reserve, createdAt: { gte: start } },
    orderBy: { resourceId: "asc" }, take: RUN_READ_CAP + 1,
  });
  if (paid.length > RUN_READ_CAP) throw unreadable("too_many_spend_rows");
  const unseen = paid.map(r => r.resourceId).filter((id): id is string => id !== null && !ledger.has(id));
  for (let i = 0; i < unseen.length; i += CHUNK) {
    const part = unseen.slice(i, i + CHUNK);
    const alive = new Set((await tx.run.findMany({ where: { id: { in: part }, pipeline: { company: { tenantId } } }, select: { id: true } })).map(r => r.id));
    for (const id of part) {
      if (!alive.has(id)) ledger.set(id, { companyId: "", projectId: "", live: false, budget: null, cost: 0n, paid: 0n, agents: new Map(), admitted: null, orphan: true });
    }
  }
  const ids = [...ledger.keys()];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await tx.activityLog.findMany({
      where: { tenantId, resource: "run", resourceId: { in: ids.slice(i, i + CHUNK) },
        action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust, RUN_BUDGET_ACTION, UNPRICED_ACTION] } },
      select: { id: true, action: true, resourceId: true, details: true, createdAt: true }, take: RUN_READ_CAP + 1,
    });
    if (rows.length > RUN_READ_CAP) throw unreadable("too_many_spend_rows");
    const perRun = new Map<string, typeof rows>();
    for (const row of rows) perRun.set(row.resourceId!, [...(perRun.get(row.resourceId!) ?? []), row]);
    for (const [runId, own] of perRun) {
      const run = ledger.get(runId)!;
      // A model call without a known price: the step holds a guess, and a guess is not a measure.
      if (own.some(r => r.action === UNPRICED_ACTION && r.createdAt >= start)) run.unpriced = true;
      const spend = own.filter(r => r.action === SPEND_ACTION.reserve || r.action === SPEND_ACTION.adjust);
      const recorded = sumRecordedSpend(spend, { tenantId, runId });
      if (spend.length >= SPEND_READ_CAP || recorded.micros === Number.MAX_SAFE_INTEGER) throw unreadable("spend_malformed");
      run.paid = BigInt(recorded.micros);
      const admitted = own.filter(r => r.action === RUN_BUDGET_ACTION).map(r => (r.details as { agentIds?: unknown } | null)?.agentIds);
      if (admitted.length === 1 && Array.isArray(admitted[0]) && admitted[0].every((v): v is string => typeof v === "string")) {
        run.admitted = admitted[0];
      }
    }
  }
  return [...ledger.values()];
}

/**
 * The budget of a run about to be inserted in this transaction, or `null` when
 * no authorized limit covers it. Throws AppError 409 (unreadable) or 402
 * SPEND_STOPPED (no room); the caller's transaction then rolls back.
 * Call only while the flag is on, in a tenant-bound transaction.
 */
export async function admitRunBudget(tx: Tx, input: RunBudgetInput): Promise<RunBudget | null> {
  const { tenantId, companyId, pipeline } = input;
  // Paid tools never run in hierarchical loops (tool-executor.ts).
  if (pipeline.pipelineType !== "SEQUENTIAL") return null;
  await tx.spendFence.createMany({ data: [{ tenantId }], skipDuplicates: true });
  const fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun: null, revision: { increment: 1 } } });
  const start = monthStart(fence.observedAt);

  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  const company = await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { config: true, agents: { select: { id: true, name: true, role: true } } } });
  if (!tenant || !company) throw unreadable("scope_missing");
  const authorized = await authorizedScopeLimits(tx, { tenantId, projectId: pipeline.id });
  if (!authorized) throw unreadable("project_limit");
  const acting = actingAgents(pipeline.steps, company.agents);
  const agentLimits = new Map<string, bigint>();
  for (const agentId of acting.ids) {
    const limit = await authorizedAgentLimit(tx, { tenantId, agentId });
    if (limit === false) throw unreadable("agent_limit");
    if (limit !== null) agentLimits.set(agentId, limit);
  }
  // The source: a project limit covers the run; agent limits only when no acting agent is without one.
  const covered = authorized.project !== null ||
    (acting.complete && acting.ids.every(id => agentLimits.has(id)));
  if (!covered) return null;
  // The spend store stopped this tenant after an overrun: no paid tool budget either.
  if (fence.halted) throw exhausted("tenant");

  const tenantLimit = decimalMicros(tenant.monthlyBudgetUsd);
  const rawCompany = (company.config as Record<string, unknown> | null)?.monthlyBudgetUsd;
  const parsedCompany = rawCompany == null ? null : validateBudgetInput(rawCompany);
  if (tenantLimit === false || (parsedCompany && !parsedCompany.ok)) throw unreadable("limit_malformed");

  const limits: { level: Level; id: string; limit: bigint }[] = [];
  if (tenantLimit !== null) limits.push({ level: "tenant", id: tenantId, limit: tenantLimit });
  if (parsedCompany?.ok) limits.push({ level: "company", id: companyId, limit: budgetMicros(parsedCompany.value) });
  if (authorized.project !== null) limits.push({ level: "project", id: pipeline.id, limit: authorized.project });
  for (const [id, limit] of agentLimits) limits.push({ level: "agent", id, limit });

  const scope = tenantLimit !== null ? {}
    : parsedCompany || agentLimits.size > 0 ? { companyId } : { companyId, projectId: pipeline.id };
  const ledger = await readLedger(tx, tenantId, scope, start);
  const rooms: RunBudget["limits"] = [];
  for (const { level, id, limit } of limits) {
    const runs = level === "company" ? ledger.filter(r => r.orphan || r.companyId === id)
      : level === "project" ? ledger.filter(r => r.orphan || r.projectId === id) : ledger;
    // For an agent only a run it certainly took no part in is left out ("" = a step whose agent is unknown).
    if (runs.some(r => r.unpriced && (level !== "agent" || r.agents.size === 0 || r.agents.has("") || r.agents.has(id)))) {
      throw unreadable("model_cost_unknown");
    }
    // Calls the customer's own executors reported; one of unknown cost cannot be measured (MAL-01 b).
    const client = await clientUsage(tx, tenantId, { companyId, projectId: pipeline.id, agentId: level === "agent" ? id : "", runId: "" }, start);
    if (client.unknownCostCalls > 0) throw unreadable("client_cost_unknown");
    const room = limit - client[level] - runs.reduce((sum, r) => sum + runExposure(r, level === "agent" ? id : null), 0n);
    if (room <= 0n) throw exhausted(level); // limit 0 = paid calls OFF
    rooms.push({ level, id, room });
  }
  let micros = rooms.reduce((low, r) => (r.room < low ? r.room : low), MAX_RUN_BUDGET_MICROS);
  const job = input.jobBudget?.maxUsd;
  if (job !== undefined) {
    const cap = BigInt(Math.floor(Number((job * 1_000_000).toPrecision(15))));
    if (cap < micros) micros = cap;
  }
  return { micros, agentIds: acting.ids, limits: rooms };
}

/** Exact NUMERIC(10,6) text. */
export function budgetUsdText(micros: bigint): string {
  return `${micros / 1_000_000n}.${String(micros % 1_000_000n).padStart(6, "0")}`;
}

/** Write the budget's record next to the run insert, in the same transaction. Later admissions read `agentIds` from it. */
export async function recordRunBudget(tx: Tx, scope: { tenantId: string; runId: string; actor: string | null }, budget: RunBudget): Promise<void> {
  await tx.activityLog.create({ data: {
    tenantId: scope.tenantId, actor: scope.actor ?? "system", action: RUN_BUDGET_ACTION, resource: "run", resourceId: scope.runId,
    details: {
      budgetUsd: budgetUsdText(budget.micros), agentIds: budget.agentIds,
      limits: budget.limits.map(l => ({ level: l.level, id: l.id, roomUsd: budgetUsdText(l.room) })),
    },
  } });
}
