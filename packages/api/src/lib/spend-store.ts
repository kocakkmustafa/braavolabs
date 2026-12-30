import type { Prisma, SpendHold } from "@prisma/client";
import { tenantTx } from "./db";
import { currentTenantId } from "./tenant-context";
import { validateBudgetInput } from "../modules/company/budget";
import { SPEND_ACTION, SPEND_READ_CAP, sumRecordedSpend } from "../modules/approval/paid-spend";
import { parseJobBudget } from "../modules/run/job-budget";
import { mayWork, type RerunStand } from "../modules/run/rerun-stand";
import { thresholdCrossing } from "../modules/spend-cap/report";
import { authorizedScopeLimits } from "../modules/spend-cap/scope-limits";
import { money, scopes, type Balances, type Call, type Hold, type Scope, type SpendStore } from "../modules/spend-cap/reservation";

type Tx = Prisma.TransactionClient;
type Transaction = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
export type Admission = {
  runId: string; stepId: string; claimAt: Date; agentId: string; companyId: string; projectId: string;
  model: string; keySource: "tenant" | "platform" | "trial" | "member"; payer: "tenant" | "platform" | "member";
  maximum: bigint | null;
  // Non-overlapping upstream ledger, including tool exposure. Missing scope
  // or unverifiable coverage must return null, never implicit zero spend.
  outside: (Balances & {
    // Identity travels with each server balance, including explicit uncapped rows.
    [K in "company" | "project" | "agent"]: Balances[K] & {
      tenantId: string; scope: K; scopeId: string; periodStartMs: number;
    };
  }) | null;
  /** The step is a person's rerun on a run that is over (run/rerun-stand.ts). Absent: only a RUNNING run may reserve. */
  rerun?: RerunStand;
};
export interface SpendAuthority {
  target(call: Call): string | null;
  // Server only, called under the tenant fence. Revalidate the binding,
  // principal, applicable approvals, enforceable maximum and legacy balances.
  admit(tx: Tx, call: Call, periodStart: Date): Promise<Admission | null>;
  // Independent of run state. Only authenticated terminal evidence may settle.
  reconcile(tx: Tx, call: Call, row: Readonly<SpendHold>, change: Hold): Promise<false | {
    verified: true; outside: Admission["outside"];
  }>;
}

function prior(row: SpendHold | null): Hold | null {
  if (!row) return null;
  const { binding, maximum, state, actual } = row;
  if (state === "settled" && actual !== null) return { binding, maximum, state, actual };
  if ((state === "open" || state === "cancelled") && actual === null) return { binding, maximum, state };
  throw new Error("Invalid persisted hold");
}

function micros(value: unknown) {
  if (value == null) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(Math.round(amount * 1e6))) {
    throw new Error("Invalid spend limit");
  }
  return BigInt(Math.round(amount * 1e6));
}

/** Runs at work write their cost as they pay. A cost that lands between the authority's reading and the check looks uncovered: read again. */
export const COVERAGE_READS = 3;

const monthly = ["company", "project", "agent"] as const;
type Identity = Pick<Admission, "companyId" | "projectId" | "agentId">;

function bound(outside: NonNullable<Admission["outside"]>, tenantId: string, a: Identity, start: Date) {
  return monthly.every(scope => {
    const source = outside[scope];
    return source?.tenantId === tenantId && source.scope === scope &&
      source.scopeId === a[`${scope}Id`] && source.periodStartMs === start.getTime() &&
      money(source.spent) && money(source.open) && (source.limit === null || money(source.limit));
  });
}

type Exposed = Pick<SpendHold, "tenantId" | "runId" | "callId" | "companyId" | "projectId" | "agentId">;
/** The warnings a reservation of `maximum` causes on the monthly limits. */
export async function publishReserved(tx: Tx, row: Exposed, start: Date, balances: Balances, maximum: bigint) {
  for (const scope of monthly) {
    const before = balances[scope];
    await publish(tx, row, start, scope, before, { ...before, open: before.open + maximum });
  }
}

async function publish(tx: Tx, row: Exposed, start: Date, scope: typeof monthly[number],
    before: Balances[Scope], after: Balances[Scope]) {
  const alert = thresholdCrossing(scope, before, after);
  if (!alert) return;
  await tx.activityLog.create({ data: {
    tenantId: row.tenantId, actor: "system", resource: "run", resourceId: row.runId,
    action: `budget.${scope}.${alert.status}`,
    details: { callId: row.callId, scopeId: row[`${scope}Id`], periodStart: start.toISOString() },
  } });
}

// A late bill can arrive after Stop. Reconstruct exposure under the fence
// without dispatch authority. Missing current coverage must not suppress
// the verified posting, tenant halt or unconditional overrun warning.
async function overrunAlerts(tx: Tx, row: SpendHold, outside: Admission["outside"]) {
  if (!row.closedAt || row.actual === null || !outside) return;
  const { tenantId, companyId, closedAt } = row;
  const start = new Date(Date.UTC(closedAt.getUTCFullYear(), closedAt.getUTCMonth(), 1));
  if (!bound(outside, tenantId, row, start)) return;
  const company = await tx.company.findFirst({ where: { tenantId, id: companyId }, select: { config: true } });
  const raw = (company?.config as Record<string, unknown> | null)?.monthlyBudgetUsd;
  const cap = raw == null ? null : validateBudgetInput(raw);
  // AJS-03: project and agent thresholds only from the authorized source.
  // Unauthorized data skips those alerts; the halt and overrun row stay.
  const authorized = await authorizedScopeLimits(tx, { tenantId, projectId: row.projectId, agentId: row.agentId });
  for (const scope of monthly) {
    const base = outside[scope];
    let limit = base.limit;
    if (scope !== "company") {
      // Same rule as admission: the authorized limit, narrowed by the authority's.
      if (!authorized) continue;
      const source = authorized[scope];
      if (source !== null && (limit === null || source < limit)) limit = source;
    }
    if (scope === "company") {
      if (!company || (cap && !cap.ok)) continue;
      const configured = micros(cap?.value);
      if (configured !== null && (limit === null || configured < limit)) limit = configured;
    }
    if (limit === null) continue;
    const where = { tenantId, [`${scope}Id`]: row[`${scope}Id`] };
    const holds = await tx.spendHold.aggregate({ where: { ...where, state: "open" }, _sum: { maximum: true } });
    const posted = await tx.spendHold.aggregate({
      where: { ...where, state: "settled", closedAt: { gte: start } }, _sum: { actual: true },
    });
    const open = base.open + (holds._sum.maximum ?? 0n);
    const spent = base.spent + (posted._sum.actual ?? 0n);
    await publish(tx, row, start, scope, { limit, open: open + row.maximum, spent: spent - row.actual },
      { limit, open, spent });
  }
}

async function snapshot(tx: Tx, tenantId: string, a: Admission, start: Date) {
  const { runId, stepId, claimAt, agentId, companyId, projectId } = a;
  const run = await tx.run.findFirst({
    where: { id: runId, pipelineId: projectId,
      pipeline: { companyId, company: { tenantId, status: "ACTIVE" } },
      steps: { some: { id: stepId, agentId, agent: { companyId }, status: "RUNNING", startedAt: claimAt } } },
    select: { status: true, completedAt: true, budgetUsd: true, jobBudget: true, pipeline: { select: { company: { select: { config: true } } } } },
  });
  if (!run || !mayWork(a.rerun, run)) return null;
  return balancesOf(tx, tenantId, a, start, run);
}

type LimitedRun = { budgetUsd: unknown; jobBudget: unknown; pipeline: { company: { config: unknown } } };
/**
 * Every limit the cap checks with what is spent and held against it, for one step of `run` (read by the caller, tenant-scoped).
 * `balances` null = something cannot be read; it is never guessed.
 */
export async function balancesOf(tx: Tx, tenantId: string, a: Pick<Admission, "runId" | "agentId" | "companyId" | "projectId" | "outside">, start: Date,
    run: LimitedRun): Promise<{ balances: Balances | null; uncovered?: true }> {
  const { runId, agentId, companyId, projectId } = a;
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  const config = run.pipeline.company.config as Record<string, unknown> | null;
  const company = config?.monthlyBudgetUsd == null ? null : validateBudgetInput(config.monthlyBudgetUsd);
  const job = parseJobBudget(run.jobBudget);
  if (!job.ok || (company && !company.ok) || !a.outside) return { balances: null };
  if (!bound(a.outside, tenantId, a, start)) return { balances: null };
  // AJS-03: project and agent limits come only from their authorized source.
  // A stored project or agent budget without its audited setter fails closed.
  const authorized = await authorizedScopeLimits(tx, { tenantId, projectId, agentId });
  if (!authorized) return { balances: null };
  const tools = await tx.activityLog.findMany({
    where: { tenantId, resourceId: runId, resource: "run", action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust] } },
    select: { id: true, action: true, details: true }, take: SPEND_READ_CAP,
  });
  const recorded = sumRecordedSpend(tools, { tenantId, runId });
  if (tools.length === SPEND_READ_CAP || recorded.micros === Number.MAX_SAFE_INTEGER) return { balances: null };
  const limits: Record<Scope, bigint | null> = {
    tenant: micros(tenant.monthlyBudgetUsd), company: micros(company?.value),
    project: authorized.project, agent: authorized.agent, run: micros(run.budgetUsd), job: micros(job.budget?.maxUsd),
  };
  const filters = { tenant: {}, company: { companyId }, project: { projectId }, agent: { agentId }, run: { runId }, job: { runId } };
  // Existing Run and RunStep amounts may overlap posted provider calls.
  // They are coverage checks, never extra line items. Refuse an incomplete
  // outside ledger instead of treating an unaccounted legacy row as free.
  // `uncovered`: only then can a second reading say more.
  const balances = {} as Record<Scope, Balances[Scope]>;
  for (const scope of scopes) {
    const base = a.outside[scope];
    if (!base || typeof base.open !== "bigint" || base.open < 0n || typeof base.spent !== "bigint" ||
        base.spent < 0n || (base.limit !== null && (typeof base.limit !== "bigint" || base.limit < 0n))) return { balances: null };
    if ((scope === "run" || scope === "job") && base.open + base.spent < BigInt(recorded.micros)) return { balances: null };
    const where = { tenantId, ...filters[scope] };
    // Outstanding exposure survives UTC rollover. A late bill is posted
    // in its settlement month. Run and job caps cover their entire lifetime.
    const holds = await tx.spendHold.aggregate({ where: { ...where, state: "open" }, _sum: { maximum: true } });
    const posted = await tx.spendHold.aggregate({
      where: { ...where, state: "settled", ...(scope === "run" || scope === "job" ? {} : { closedAt: { gte: start } }) },
      _sum: { actual: true },
    });
    const runFilter = {
      pipeline: { company: { tenantId }, ...(scope === "company" ? { companyId } : {}) },
      ...(scope === "project" ? { pipelineId: projectId } : {}),
      ...(scope === "run" || scope === "job" ? { id: runId } : { createdAt: { gte: start } }),
    };
    const covered = base.spent + (posted._sum.actual ?? 0n);
    if (scope !== "agent") {
      const summary = await tx.run.aggregate({ where: runFilter, _sum: { costUsd: true } });
      if ((micros(summary._sum.costUsd) ?? 0n) > covered) return { balances: null, uncovered: true };
    }
    const steps = await tx.runStep.aggregate({
      where: { run: runFilter, ...(scope === "agent" ? { agentId } : {}) }, _sum: { costUsd: true },
    });
    if ((micros(steps._sum.costUsd) ?? 0n) > covered) return { balances: null, uncovered: true };
    const limit = limits[scope];
    balances[scope] = {
      limit: limit === null || (base.limit !== null && base.limit < limit) ? base.limit : limit,
      open: base.open + (holds._sum.maximum ?? 0n), spent: base.spent + (posted._sum.actual ?? 0n),
    };
  }
  return { balances };
}

/** The month turned after the fence was read: the balances are those of the month before. Nothing was written. */
class PeriodChanged extends Error {}

// The transition is the trusted #620 policy. No external work, retries or
// dispatch inside the transaction. Only the commit winner receives allow.
export function spendStore(authority: SpendAuthority, transaction: Transaction = tenantTx): SpendStore {
  return {
    async transact(call, action, transition) {
      const { tenantId, callId, binding } = call;
      if (currentTenantId() !== tenantId) throw new Error("Invalid spend tenant");
      const attempt = () => transaction(async tx => {
        await tx.spendFence.createMany({ data: [{ tenantId }], skipDuplicates: true });
        const targetRun = action === "reserve" ? authority.target(call) : null;
        const fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun, revision: { increment: 1 } } });
        const key = { tenantId, callId };
        const row = await tx.spendHold.findUnique({ where: { tenantId_callId: key } });
        const previous = prior(row);
        const at = fence.observedAt;
        const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
        const admit = async () => {
          const admission = action === "reserve" && !fence.halted ? await authority.admit(tx, call, new Date(start)) : null;
          return { admission, view: admission && targetRun && admission.runId === targetRun ? await snapshot(tx, tenantId, admission, start) : null };
        };
        let { admission, view } = await admit();
        for (let n = 1; n < COVERAGE_READS && view?.uncovered; n++) ({ admission, view } = await admit());
        const authorized = action === "resolve" ? !!row && row.binding === binding : !!view;
        const { write, result } = transition({ authorized, prior: previous, balances: view?.balances ?? null,
          maximum: admission?.maximum ?? null });
        if (!write) return result;
        if (!authorized || write.binding !== binding) throw new Error("Invalid spend write");
        let posted: SpendHold;
        if (action === "reserve") {
          if (!admission || !view?.balances || previous || write.state !== "open" || write.maximum !== admission.maximum) {
            throw new Error("Invalid reservation");
          }
          const { companyId, projectId, agentId, runId, stepId, claimAt, model, keySource, payer } = admission;
          posted = await tx.spendHold.create({ data: { ...key, binding, companyId, projectId, agentId, runId, stepId,
            claimAt, model, keySource, payer, maximum: write.maximum, state: "open" } });
          if (posted.createdAt.getUTCFullYear() !== start.getUTCFullYear() ||
              posted.createdAt.getUTCMonth() !== start.getUTCMonth()) throw new PeriodChanged("Spend period changed");
          // Only the winning insert can publish. The run activity feed reads
          // committed rows, so rollback and duplicate deliveries are silent.
          await publishReserved(tx, posted, start, view.balances, posted.maximum);
        } else {
          if (!row || row.state !== "open" || write.state === "open" || row.maximum !== write.maximum) {
            throw new Error("Invalid settlement");
          }
          const proof = await authority.reconcile(tx, call, row, write);
          if (!proof || proof.verified !== true) throw new Error("Unverified settlement");
          posted = await tx.spendHold.update({
            where: { tenantId_callId: key, state: "open", binding },
            data: { state: write.state, actual: write.actual ?? null, closedAt: at },
          });
          if (posted.actual !== null && posted.actual > posted.maximum) {
            await overrunAlerts(tx, posted, proof.outside);
            await tx.spendFence.update({ where: { tenantId }, data: { halted: true } });
            await tx.activityLog.create({ data: {
              tenantId, actor: "system", resource: "run", resourceId: posted.runId,
              action: "budget.overrun", details: { callId: posted.callId },
            } });
          }
        }
        // Append the exact final to the activity ledger once. Run/step
        // summaries already include provider usage and must not be incremented again.
        await tx.activityLog.create({ data: {
          tenantId, actor: "system", resource: "run", resourceId: posted.runId,
          action: posted.state === "settled" ? "model.spend" : "model.hold." + posted.state,
          details: { callId, runStepId: posted.stepId, maximumMicros: posted.maximum.toString(),
            actualMicros: posted.actual?.toString() ?? null, overrun: posted.actual !== null && posted.actual > posted.maximum },
        } });
        return result;
      });
      try {
        return await attempt();
      } catch (err) {
        // Rolled back, nothing sent. An approved call is not refused because of the date: decided once more, from the start,
        // against the limits of the new month.
        if (!(err instanceof PeriodChanged)) throw err;
        return attempt();
      }
    },
  };
}
