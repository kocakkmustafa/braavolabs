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
// budgets handed out together never exceed the room of a limit. What happens
// after the admission (runs without a budget, a lowered limit, a run that goes
// on later) is caught by `checkMonth`, before each paid tool and each step.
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
import { OUTSIDE_TRIGGER } from "../run/anchor-run";
import { approvalsWait } from "../approval/wait-switch";

type Tx = Prisma.TransactionClient;
type Level = "tenant" | "company" | "project" | "agent";

export const RUN_BUDGET_ACTION = "run.budget";
/** Written by executor.ts when a worker's step was taken over while it was paying. */
const LOST_CLAIM_ACTION = "run_step.lost_claim";
export const RUN_BUDGET_UNREADABLE = "RUN_BUDGET_UNREADABLE";
/** 409: a waiting run cannot go on, because its budget no longer fits a monthly limit. Its card stays open. */
export const RUN_BUDGET_NO_ROOM = "RUN_BUDGET_NO_ROOM";
/** Runs and ledger rows one admission reads; more counts as unreadable, never as a partial sum. */
export const RUN_READ_CAP = 10_000;
/** Steps with a cost in the month one admission reads; more counts as unreadable. */
export const STEP_READ_CAP = 50_000;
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

function exhausted(level: Level, halted = false): AppError {
  return new AppError(SPEND_STOPPED_STATUS, "Spend limit reached", { scope: level, ...(halted ? { halted } : {}) }, SPEND_STOPPED);
}

type AgentRow = { id: string; name: string; role: string };

/**
 * Every agent the executor could pick for these steps (executor.ts: exact role
 * or name, then name without case, then loose). It takes the first match by
 * id; here all matches of the deciding tier count, which is never less. `complete`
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

/** One step's money. `cost` and `settled` are this month's and describe the same calls; `total` is the step row's whole cost. */
export type StepMoney = { agentId: string; cost: bigint; total: bigint; settled: bigint; open: bigint;
  /** A worker lost its claim on this step after paying: that money is on its holds only, never in the run cost. */
  lost?: true };
/** One run's money of the current UTC month. */
export type RunLedger = {
  companyId: string; projectId: string; live: boolean; budget: bigint | null;
  steps: Map<string, StepMoney>;
  /** Run cost that no step row explains; it has no date of its own (run-budget.md, "Which month"). */
  undated: bigint;
  paid: bigint;
  /** Every agent of the run's steps and holds, in any month ("" = a step whose agent is unknown). */
  agents: Set<string>;
  /** Agents the run's budget was admitted for; null = unknown, so it counts for every agent. */
  admitted: readonly string[] | null;
  /** The run was deleted and only its paid tools are left: its scopes are unknown, so it counts for all of them. */
  orphan?: true;
  /** It made a model call of unknown price this month: its cost is a guess. */
  unpriced?: true;
  /** Its paid tool records of this month cannot be added up: `paid` is unknown. */
  malformed?: true;
};

/** Only a run this agent certainly took no part in is left out. */
export function mayInvolve(run: RunLedger, agentId: string): boolean {
  return run.agents.size === 0 || run.agents.has("") || run.agents.has(agentId);
}

/** The paid tools of a run whose record is malformed: unknown for its scopes, its agents and the agents it was admitted for. */
export function paidUnknown(run: RunLedger, agentId: string | null): boolean {
  return run.malformed === true && (agentId === null || mayInvolve(run, agentId) || run.admitted?.includes(agentId) === true);
}

/**
 * Money of one run that counts against one limit this month. A step's cost and
 * its settled holds describe the same calls (the larger one wins, per step, so
 * two steps never hide each other); the undated rest of the run cost counts
 * less what settled holds already show beyond their step's cost: the run took
 * it from the step's result although the row missed it. A lost claim is the
 * exception: its result is thrown away, so its holds come on top. Open holds and
 * paid tools come on top. A step cost may already contain a paid tool: it then
 * counts twice, the safe side paid-spend.ts takes too. A live run counts at
 * least its whole budget: the larger of the two, never the sum. Pure.
 */
export function runExposure(run: RunLedger, agentId: string | null): bigint {
  const used = runUse(run, agentId);
  return takesPart(run, agentId) && run.live && run.budget !== null ? max(run.budget, used) : used;
}

/** Budget and paid tools are not split per agent: they count in full for each agent of the run. */
export const takesPart = (run: RunLedger, agentId: string | null) =>
  agentId === null || run.admitted === null || run.admitted.includes(agentId) || run.agents.has(agentId);

/** The part of `runExposure` that is spent or held already, without the unused rest of a live budget. Pure. */
export function runUse(run: RunLedger, agentId: string | null): bigint {
  const steps = [...run.steps.values()];
  const explained = steps.reduce((sum, s) => sum + (s.lost ? 0n : max(s.settled - s.total)), 0n);
  const rest = max(run.undated - explained);
  const own = steps.filter(s => agentId === null || s.agentId === agentId || s.agentId === "");
  return own.reduce((sum, s) => sum + max(s.cost, s.settled) + s.open, 0n)
    + (agentId === null || mayInvolve(run, agentId) ? rest : 0n) + (takesPart(run, agentId) ? run.paid : 0n);
}

type StepDates = { status: string; createdAt: Date; startedAt: Date | null; completedAt: Date | null };
const ENDED_STEP: readonly string[] = ["COMPLETED", "FAILED", "ROLLED_BACK"];

/**
 * Whether a step's cost counts in the month that begins at `start`. The row has
 * one cost and no split, so only a step that certainly ended before the month is
 * left out; one that reaches into it counts in full. `runEnd` stands in for a
 * step that never got its own end (null = the run is live). Pure.
 */
export function stepInMonth(step: StepDates, runEnd: Date | null, start: Date): boolean {
  if (step.createdAt >= start || (step.startedAt !== null && step.startedAt >= start)) return true;
  const end = ENDED_STEP.includes(step.status) && step.completedAt !== null ? step.completedAt : runEnd;
  return end === null || end >= start;
}

/** A run without any money yet. */
export const runEntry = (companyId: string, projectId: string, over: Partial<RunLedger> = {}): RunLedger =>
  ({ companyId, projectId, live: false, budget: null, steps: new Map(), undated: 0n, paid: 0n, agents: new Set(), admitted: null, ...over });

/** What a run's own records of the month say: calls of unknown price, its paid tools and the agents it was admitted for. */
export function applyRecords(run: RunLedger, own: readonly { id: string; action: string; details: unknown }[], scope: { tenantId: string; runId: string }): void {
  // A model call without a known price: the step holds a guess, and a guess is not a measure.
  if (own.some(r => r.action === UNPRICED_ACTION)) run.unpriced = true;
  const spend = own.filter(r => r.action === SPEND_ACTION.reserve || r.action === SPEND_ACTION.adjust);
  const recorded = sumRecordedSpend(spend, scope);
  // Refused per limit (admitRunBudget): it must not stop an agent or a project that has no part in this run.
  if (spend.length >= SPEND_READ_CAP || recorded.micros === Number.MAX_SAFE_INTEGER) run.malformed = true;
  else run.paid = BigInt(recorded.micros);
  const admitted = own.filter(r => r.action === RUN_BUDGET_ACTION).map(r => (r.details as { agentIds?: unknown } | null)?.agentIds);
  if (admitted.length === 1 && Array.isArray(admitted[0]) && admitted[0].every((v): v is string => typeof v === "string")) {
    run.admitted = admitted[0];
  } else if (admitted.length > 0) {
    run.admitted = null; // unreadable: its paid tools count for every agent
    if (run.malformed) run.agents.add(""); // and when they cannot be read either, they refuse every agent
  }
}

/** Runs with money, or a live budget, in the month that begins at `start`. `scope` is the widest limited scope. */
async function readLedger(tx: Tx, tenantId: string, scope: { companyId?: string; projectId?: string }, start: Date): Promise<RunLedger[]> {
  const since = { gte: start };
  const where: Prisma.RunWhereInput = {
    trigger: { not: OUTSIDE_TRIGGER }, // the ask of an outside program has no step and costs nothing (OTO-02)
    pipeline: { company: { tenantId }, ...(scope.companyId ? { companyId: scope.companyId } : {}) },
    ...(scope.projectId ? { pipelineId: scope.projectId } : {}),
    OR: [{ createdAt: since }, { updatedAt: since }, { completedAt: since }, { status: { in: [...LIVE] } },
      { steps: { some: { OR: [{ createdAt: since }, { startedAt: since }, { completedAt: since }] } } }],
  };
  const runs = await tx.run.findMany({
    where, take: RUN_READ_CAP + 1,
    select: { id: true, status: true, costUsd: true, budgetUsd: true, updatedAt: true, completedAt: true, pipelineId: true, pipeline: { select: { companyId: true } } },
  });
  if (runs.length > RUN_READ_CAP) throw unreadable("too_many_runs");
  const ledger = new Map<string, RunLedger>();
  const entry = runEntry;
  const ends = new Map<string, Date | null>();
  const waits = approvalsWait();
  for (const r of runs) {
    const live = (LIVE as readonly string[]).includes(r.status);
    // OTO-02: a run that may wait without an end keeps no unused budget; it asks for it when it goes on (admitWaitingRun).
    const keeps = live && !(waits && r.status === "WAITING_APPROVAL");
    // A cancelled run gets its end at once, but the turn in flight writes its cost later: the last write is the end.
    const end = live ? null : r.completedAt !== null && r.completedAt > r.updatedAt ? r.completedAt : r.updatedAt;
    ends.set(r.id, end);
    ledger.set(r.id, entry(r.pipeline.companyId, r.pipelineId, {
      live: keeps, budget: r.budgetUsd === null ? null : cost(r.budgetUsd),
      // Checked in every month; it counts only when the run did not end before this one.
      undated: cost(r.costUsd),
    }));
  }
  for (const s of await tx.runStep.groupBy({ by: ["runId", "agentId"], where: { run: where }, _sum: { costUsd: true } })) {
    const run = ledger.get(s.runId);
    if (!run) continue;
    run.agents.add(s.agentId ?? "");
    run.undated = max(run.undated - cost(s._sum.costUsd));
  }
  for (const r of runs) {
    const end = ends.get(r.id)!;
    if (end !== null && end < start) ledger.get(r.id)!.undated = 0n;
  }
  const stepSelect = { id: true, runId: true, agentId: true, status: true, costUsd: true, createdAt: true, startedAt: true, completedAt: true } as const;
  const rows = await tx.runStep.findMany({
    where: { run: where, costUsd: { gt: 0 },
      OR: [{ createdAt: since }, { startedAt: since }, { completedAt: since }, { completedAt: null }, { status: { notIn: ["COMPLETED", "FAILED", "ROLLED_BACK"] } }] },
    select: stepSelect, take: STEP_READ_CAP + 1,
  });
  if (rows.length > STEP_READ_CAP) throw unreadable("too_many_steps");
  const addStep = (row: (typeof rows)[number]) => {
    const run = ledger.get(row.runId);
    if (!run || run.steps.has(row.id)) return;
    const total = cost(row.costUsd);
    const end = ends.has(row.runId) ? ends.get(row.runId)! : null;
    run.steps.set(row.id, { agentId: row.agentId ?? "", cost: stepInMonth(row, end, start) ? total : 0n, total, settled: 0n, open: 0n });
  };
  rows.forEach(addStep);

  // Same period rule as the spend store: open holds always, settled ones by their settlement month.
  const holds = await tx.spendHold.groupBy({
    by: ["runId", "stepId", "agentId", "companyId", "projectId", "state"], _sum: { maximum: true, actual: true },
    where: { tenantId, ...(scope.companyId ? { companyId: scope.companyId } : {}), ...(scope.projectId ? { projectId: scope.projectId } : {}),
      OR: [{ state: "open" }, { state: "settled", closedAt: since }] },
  });
  // A hold settled this month may belong to a step that ended earlier: its cost is not counted, but it is needed to compare.
  const known = new Set(rows.map(r => r.id));
  const late = [...new Set(holds.map(h => h.stepId))].filter(id => !known.has(id));
  for (let i = 0; i < late.length; i += CHUNK) {
    (await tx.runStep.findMany({
      where: { id: { in: late.slice(i, i + CHUNK) }, run: { pipeline: { company: { tenantId } } } }, select: stepSelect,
    })).forEach(addStep);
  }
  for (const h of holds) {
    // A late bill of an older or deleted run still counts in this month.
    const run = ledger.get(h.runId) ?? entry(h.companyId, h.projectId, { admitted: [] });
    ledger.set(h.runId, run);
    run.agents.add(h.agentId);
    const step = run.steps.get(h.stepId) ?? { agentId: h.agentId, cost: 0n, total: 0n, settled: 0n, open: 0n };
    run.steps.set(h.stepId, step);
    if (step.agentId !== h.agentId) step.agentId = ""; // the records disagree: it counts for every agent
    if (h.state === "open") step.open += h._sum.maximum ?? 0n;
    else step.settled += h._sum.actual ?? 0n;
  }

  // Paid tools by the date of their reservation. The run may be untouched this month, or deleted: that deletes no money.
  const paid = await tx.activityLog.groupBy({
    by: ["resourceId"], where: { tenantId, resource: "run", action: SPEND_ACTION.reserve, createdAt: since },
    orderBy: { resourceId: "asc" }, take: RUN_READ_CAP + 1,
  });
  if (paid.length > RUN_READ_CAP) throw unreadable("too_many_spend_rows");
  const unseen = paid.map(r => r.resourceId).filter((id): id is string => id !== null && !ledger.has(id));
  for (let i = 0; i < unseen.length; i += CHUNK) {
    const part = unseen.slice(i, i + CHUNK);
    const alive = new Map((await tx.run.findMany({
      where: { id: { in: part }, pipeline: { company: { tenantId } } }, select: { id: true, pipelineId: true, pipeline: { select: { companyId: true } } },
    })).map(r => [r.id, r]));
    for (const id of part) {
      const run = alive.get(id);
      if (!run) { ledger.set(id, entry("", "", { orphan: true })); continue; }
      // Another company's or project's run counts for none of these limits: its records must not refuse this one either.
      if ((scope.companyId && run.pipeline.companyId !== scope.companyId) || (scope.projectId && run.pipelineId !== scope.projectId)) continue;
      ledger.set(id, entry(run.pipeline.companyId, run.pipelineId));
    }
  }
  // A lost claim is recorded on its step (executor.ts): what its holds show beyond the step's cost is missing from the run cost too.
  const beyond = new Map([...ledger.values()].filter(r => r.undated > 0n)
    .flatMap(r => [...r.steps]).filter(([, s]) => s.settled > s.total));
  const beyondIds = [...beyond.keys()];
  for (let i = 0; i < beyondIds.length; i += CHUNK) {
    for (const row of await tx.activityLog.groupBy({
      by: ["resourceId"], where: { tenantId, resource: "run_step", action: LOST_CLAIM_ACTION, resourceId: { in: beyondIds.slice(i, i + CHUNK) } },
    })) beyond.get(row.resourceId!)!.lost = true;
  }
  const ids = [...ledger.keys()];
  // Runs known only through a hold or a paid tool: who took part comes from their steps; no steps (deleted) = unknown.
  const read = new Set(runs.map(r => r.id));
  const others = ids.filter(id => !read.has(id));
  for (let i = 0; i < others.length; i += CHUNK) {
    const part = others.slice(i, i + CHUNK);
    const seen = new Set<string>();
    for (const s of await tx.runStep.groupBy({ by: ["runId", "agentId"], where: { runId: { in: part }, run: { pipeline: { company: { tenantId } } } } })) {
      seen.add(s.runId);
      ledger.get(s.runId)!.agents.add(s.agentId ?? "");
    }
    for (const id of part) {
      if (seen.has(id)) continue;
      const run = ledger.get(id)!;
      run.agents.add("");
      run.admitted = null; // its paid tools may be anyone's, too
    }
  }
  for (let i = 0; i < ids.length; i += CHUNK) {
    const logs = await tx.activityLog.findMany({
      where: { tenantId, resource: "run", resourceId: { in: ids.slice(i, i + CHUNK) },
        // An adjustment only ever lowers a reservation of the same month (sumRecordedSpend ignores one without it), never below 0.
        OR: [{ action: RUN_BUDGET_ACTION }, { action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust, UNPRICED_ACTION] }, createdAt: since }] },
      select: { id: true, action: true, resourceId: true, details: true }, take: RUN_READ_CAP + 1,
    });
    if (logs.length > RUN_READ_CAP) throw unreadable("too_many_spend_rows");
    const perRun = new Map<string, typeof logs>();
    for (const row of logs) {
      const own = perRun.get(row.resourceId!);
      if (own) own.push(row); else perRun.set(row.resourceId!, [row]);
    }
    for (const [runId, own] of perRun) applyRecords(ledger.get(runId)!, own, { tenantId, runId });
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

  const { limits, malformed, acting, project } = await readLimits(tx, tenantId, companyId, pipeline);
  // The source: a project limit covers the run; agent limits only when no acting agent is without one.
  const limited = new Set(limits.filter(l => l.level === "agent").map(l => l.id));
  const covered = project !== null || (acting.complete && acting.ids.every(id => limited.has(id)));
  if (!covered) return null;
  // The spend store stopped this tenant after an overrun: no paid tool budget either.
  if (fence.halted) throw exhausted("tenant", true);
  if (malformed) throw unreadable("limit_malformed");
  const rooms = await roomsOf(tx, { tenantId, companyId, projectId: pipeline.id }, limits, start, runExposure);
  for (const { level, room } of rooms) if (room <= 0n) throw exhausted(level); // limit 0 = paid calls OFF
  let micros = rooms.reduce((low, r) => (r.room < low ? r.room : low), MAX_RUN_BUDGET_MICROS);
  const job = input.jobBudget?.maxUsd;
  if (job !== undefined) {
    const cap = BigInt(Math.floor(Number((job * 1_000_000).toPrecision(15))));
    if (cap < micros) micros = cap;
  }
  return { micros, agentIds: acting.ids, limits: rooms };
}

/**
 * OTO-02 (APPROVALS_WAIT): a run that waited for a person goes on. While it waited only its use counted, so its budget may have been
 * given to other runs. Called in the transaction that has just moved the run on: it now counts with its whole budget again, and every
 * limit must still hold. The tenant's fence is taken first, as in the admission, so decisions of the same second are counted one after
 * the other. No room = 409 RUN_BUDGET_NO_ROOM: the caller's transaction rolls back and the card stays open. A stop of the
 * account's spending is not asked here; the paid tool itself asks it.
 */
export async function admitWaitingRun(tx: Tx, at: { tenantId: string; runId: string }): Promise<void> {
  const { tenantId, runId } = at;
  const run = await tx.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } },
    select: { budgetUsd: true, steps: { select: { agentId: true }, distinct: ["agentId"] }, pipeline: { select: { id: true, companyId: true, steps: true } } },
  });
  if (!run || run.budgetUsd === null) return;
  await tx.spendFence.createMany({ data: [{ tenantId }], skipDuplicates: true });
  const fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun: null, revision: { increment: 1 } } });
  const { pipeline } = run;
  const agents = run.steps.map(s => s.agentId).filter((id): id is string => !!id);
  const { limits, malformed } = await readLimits(tx, tenantId, pipeline.companyId, pipeline, agents);
  if (malformed) throw unreadable("limit_malformed");
  if (limits.length === 0) return;
  const rooms = await roomsOf(tx, { tenantId, companyId: pipeline.companyId, projectId: pipeline.id }, limits, monthStart(fence.observedAt), runExposure, true);
  const full = rooms.find(r => r.room < 0n);
  if (full) {
    throw new AppError(409, `The monthly spend limit of the ${full.level === "tenant" ? "account" : full.level} has no room for this run's budget now; the card stays open`,
      { scope: full.level }, RUN_BUDGET_NO_ROOM);
  }
}

/** The two refusals of a run that would go on: the card stays open, nothing was sent. */
export const isBudgetRefusal = (err: unknown): err is AppError =>
  err instanceof AppError && (err.code === RUN_BUDGET_NO_ROOM || err.code === RUN_BUDGET_UNREADABLE);

type Limit = { level: Level; id: string; limit: bigint };

/** The monthly limits that count for this pipeline's steps, and for `moreAgents`. One that cannot be read or proven throws. */
async function readLimits(tx: Tx, tenantId: string, companyId: string, pipeline: { id: string; steps: unknown }, moreAgents: readonly string[] = []) {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  const company = await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { config: true, agents: { select: { id: true, name: true, role: true } } } });
  if (!tenant || !company) throw unreadable("scope_missing");
  const authorized = await authorizedScopeLimits(tx, { tenantId, projectId: pipeline.id });
  if (!authorized) throw unreadable("project_limit");
  const acting = actingAgents(pipeline.steps, company.agents);
  const agentLimits = new Map<string, bigint>();
  for (const agentId of new Set([...acting.ids, ...moreAgents])) {
    const limit = await authorizedAgentLimit(tx, { tenantId, agentId });
    if (limit === false) throw unreadable("agent_limit");
    if (limit !== null) agentLimits.set(agentId, limit);
  }
  const tenantLimit = decimalMicros(tenant.monthlyBudgetUsd);
  const rawCompany = (company.config as Record<string, unknown> | null)?.monthlyBudgetUsd;
  const parsedCompany = rawCompany == null ? null : validateBudgetInput(rawCompany);
  const malformed = tenantLimit === false || parsedCompany?.ok === false; // the caller refuses, once it knows that a limit counts

  const limits: Limit[] = [];
  if (tenantLimit !== null && tenantLimit !== false) limits.push({ level: "tenant", id: tenantId, limit: tenantLimit });
  if (parsedCompany?.ok) limits.push({ level: "company", id: companyId, limit: budgetMicros(parsedCompany.value) });
  if (authorized.project !== null) limits.push({ level: "project", id: pipeline.id, limit: authorized.project });
  for (const [id, limit] of agentLimits) limits.push({ level: "agent", id, limit });

  return { limits, malformed, acting, project: authorized.project };
}

/** What is left of each limit this month; `money` says how one run counts. Anything unreadable throws. */
async function roomsOf(
  tx: Tx, at: { tenantId: string; companyId: string; projectId: string }, limits: readonly Limit[], start: Date,
  money: (run: RunLedger, agentId: string | null) => bigint, exactFits = false,
): Promise<RunBudget["limits"]> {
  const { tenantId, companyId, projectId } = at;
  const has = (level: Level) => limits.some(l => l.level === level);
  const scope = has("tenant") ? {} : has("company") || has("agent") ? { companyId } : { companyId, projectId };
  const ledger = await readLedger(tx, tenantId, scope, start);
  const rooms: RunBudget["limits"] = [];
  for (const { level, id, limit } of limits) {
    const runs = level === "company" ? ledger.filter(r => r.orphan || r.companyId === id)
      : level === "project" ? ledger.filter(r => r.orphan || r.projectId === id)
      : level === "agent" ? ledger.filter(r => r.orphan || r.companyId === companyId) : ledger; // an agent works in one company
    if (runs.some(r => r.unpriced && (level !== "agent" || mayInvolve(r, id)))) {
      throw unreadable("model_cost_unknown");
    }
    if (runs.some(r => paidUnknown(r, level === "agent" ? id : null))) throw unreadable("spend_malformed");
    // Calls the customer's own executors reported; one of unknown cost cannot be measured (MAL-01 b).
    const client = await clientUsage(tx, tenantId, { companyId, projectId, agentId: level === "agent" ? id : "", runId: "" }, start);
    if (client.unknownCostCalls > 0) throw unreadable("client_cost_unknown");
    const room = limit - client[level] - runs.reduce((sum, r) => sum + money(r, level === "agent" ? id : null), 0n);
    rooms.push({ level, id, room });
    if (room < 0n || (room === 0n && !exactFits)) break; // used up: the caller stops here, the limits after it are not read
  }
  return rooms;
}

export type MonthVerdict = { ok: true } | { ok: false; level: Level | null; error: string };

/**
 * ENT-06 e: the monthly limits of a run that is already going, read again NOW. `needMicros` is what the caller wants to spend (a paid
 * tool's estimate; 0 = "may it go on at all"). Every run counts with what it has spent, not with its unused budget: each one asks
 * again before it spends, so nothing has to be kept free. So runs without a budget, a lowered limit, a changed plan and a finished
 * run that goes on again are all covered here.
 *
 * `reserve`: the caller writes its spend row in this same transaction. The tenant's fence is then taken first, as in the admission
 * and the spend store, so two reservations never use the same room. Without it this is only a look ahead.
 * No limit = nothing to check. Anything unreadable refuses. A database error is thrown: the caller refuses then.
 */
export async function checkMonth(tx: Tx, a: {
  tenantId: string; runId: string; needMicros: number;
  /** What this run has spent on models so far, all steps, also what no row shows yet. */
  committedMicros: number; reserve: boolean;
}): Promise<MonthVerdict> {
  const { tenantId, runId } = a;
  const refuse = (level: Level | null, error: string): MonthVerdict => ({ ok: false, level, error });
  const unread = "the monthly spend could not be read; the action was not run";
  if (![a.needMicros, a.committedMicros].every(v => Number.isSafeInteger(v) && v >= 0)) return refuse(null, unread);
  try {
    let fence: { halted: boolean; observedAt: Date } | null = null;
    if (a.reserve) {
      await tx.spendFence.createMany({ data: [{ tenantId }], skipDuplicates: true });
      fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun: null, revision: { increment: 1 } } });
    }
    const run = await tx.run.findFirst({
      where: { id: runId, pipeline: { company: { tenantId } } },
      select: { costUsd: true, steps: { select: { agentId: true, costUsd: true } },
        pipeline: { select: { id: true, companyId: true, steps: true, pipelineType: true, managerAgentId: true } } },
    });
    if (!run) return refuse(null, unread);
    const { pipeline } = run;
    // The manager takes part only in a hierarchical pipeline; elsewhere the column is unchecked text and may name nobody.
    const manager = pipeline.pipelineType === "HIERARCHICAL" ? pipeline.managerAgentId : null;
    const agents = [...run.steps.map(s => s.agentId), manager].filter((id): id is string => !!id);
    const { limits, malformed } = await readLimits(tx, tenantId, pipeline.companyId, pipeline, agents);
    if (malformed) return refuse(null, unread);
    if (limits.length === 0) return { ok: true };
    if (a.needMicros > 0) {
      fence ??= await tx.spendFence.findUnique({ where: { tenantId } });
      if (fence?.halted) return refuse("tenant", "spending is stopped for this account after an overrun; the action was not run");
    }
    // Turns of the running step whose cost no row has yet.
    const stored = max(cost(run.costUsd), run.steps.reduce((sum, s) => sum + cost(s.costUsd), 0n));
    const need = BigInt(a.needMicros) + max(BigInt(a.committedMicros) - stored);
    const start = monthStart(a.reserve ? fence!.observedAt : new Date());
    const rooms = await roomsOf(tx, { tenantId, companyId: pipeline.companyId, projectId: pipeline.id }, limits, start, runUse);
    // Used up refuses also a caller that asks for nothing: a limit of 0 is OFF.
    const full = rooms.find(r => r.room <= 0n || need > r.room);
    if (!full) return { ok: true };
    return refuse(full.level, `the monthly spend limit of the ${full.level === "tenant" ? "account" : full.level} does not cover it; the action was not run`);
  } catch (err) {
    if (err instanceof AppError) return refuse(null, unread);
    throw err;
  }
}

/** Micro-USD. `limit` null = the agent has none, false = it cannot be proven; `used` null = the spend cannot be read. */
export type AgentMonth = { limit: bigint | null | false; used: bigint | null };

/**
 * ONY-07: what one agent has spent or holds this UTC month, counted as `checkMonth` counts it, with or without a limit. A look
 * only, for the person who decides about a card. A database error is thrown.
 */
export async function agentMonthIn(tx: Tx, at: { tenantId: string; companyId: string; projectId: string; agentId: string }): Promise<AgentMonth> {
  const { tenantId, agentId } = at;
  const limit = await authorizedAgentLimit(tx, { tenantId, agentId });
  try {
    // Against a limit of 0 the room left is exactly the use, negative.
    const [{ room }] = await roomsOf(tx, at, [{ level: "agent", id: agentId, limit: 0n }], monthStart(new Date()), runUse);
    return { limit, used: -room };
  } catch (err) {
    if (err instanceof AppError) return { limit, used: null };
    throw err;
  }
}

/** Is the monthly re-read on? The provider spend cap already checks every model call against these limits, and refuses paid tools or checks them itself (lib/connector-ceiling.ts). */
export function monthCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RUN_BUDGET_SOURCE === "true" && env.PROVIDER_SPEND_CAP !== "true";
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
