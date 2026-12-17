import type { Prisma, SpendHold } from "@prisma/client";
import { tenantTx } from "./db";
import { currentTenantId } from "./tenant-context";
import { validateBudgetInput } from "../modules/company/budget";
import { SPEND_ACTION, SPEND_READ_CAP, sumRecordedSpend } from "../modules/approval/paid-spend";
import { parseJobBudget } from "../modules/run/job-budget";
import { scopes, type Balances, type Call, type Hold, type Scope, type SpendStore } from "../modules/spend-cap/reservation";

type Tx = Prisma.TransactionClient;
type Transaction = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
export type Admission = {
  runId: string; stepId: string; claimAt: Date; agentId: string; companyId: string; projectId: string;
  model: string; keySource: "tenant" | "platform" | "trial"; payer: "tenant" | "platform";
  maximum: bigint | null;
  // Non-overlapping upstream ledger, including tool exposure. Missing scope
  // or unverifiable coverage must return null, never implicit zero spend.
  outside: Balances | null;
};
export interface SpendAuthority {
  target(call: Call): string | null;
  // Server only, called under the tenant fence. Revalidate the binding,
  // principal, applicable approvals, enforceable maximum and legacy balances.
  admit(tx: Tx, call: Call, periodStart: Date): Promise<Admission | null>;
  // Independent of run state. Only authenticated terminal evidence may settle.
  reconcile(tx: Tx, call: Call, row: Readonly<SpendHold>, change: Hold): Promise<boolean>;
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

async function snapshot(tx: Tx, tenantId: string, a: Admission, start: Date) {
  const { runId, stepId, claimAt, agentId, companyId, projectId } = a;
  const run = await tx.run.findFirst({
    where: { id: runId, status: "RUNNING", pipelineId: projectId,
      pipeline: { companyId, company: { tenantId, status: "ACTIVE" } },
      steps: { some: { id: stepId, agentId, agent: { companyId }, status: "RUNNING", startedAt: claimAt } } },
    select: { budgetUsd: true, jobBudget: true, pipeline: { select: { company: { select: { config: true } } } } },
  });
  if (!run) return null;
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  const config = run.pipeline.company.config as Record<string, unknown> | null;
  const company = config?.monthlyBudgetUsd == null ? null : validateBudgetInput(config.monthlyBudgetUsd);
  const job = parseJobBudget(run.jobBudget);
  if (!job.ok || (company && !company.ok) || !a.outside) return { balances: null };
  const tools = await tx.activityLog.findMany({
    where: { tenantId, resourceId: runId, resource: "run", action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust] } },
    select: { id: true, action: true, details: true }, take: SPEND_READ_CAP,
  });
  const recorded = sumRecordedSpend(tools, { tenantId, runId });
  if (tools.length === SPEND_READ_CAP || recorded.micros === Number.MAX_SAFE_INTEGER) return { balances: null };
  const limits: Record<Scope, bigint | null> = {
    tenant: micros(tenant.monthlyBudgetUsd), company: micros(company?.value),
    project: null, agent: null, run: micros(run.budgetUsd), job: micros(job.budget?.maxUsd),
  };
  const filters = { tenant: {}, company: { companyId }, project: { projectId }, agent: { agentId }, run: { runId }, job: { runId } };
  // Existing Run and RunStep amounts may overlap posted provider calls.
  // They are coverage checks, never extra line items. Refuse an incomplete
  // outside ledger instead of treating an unaccounted legacy row as free.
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
      if ((micros(summary._sum.costUsd) ?? 0n) > covered) return { balances: null };
    }
    const steps = await tx.runStep.aggregate({
      where: { run: runFilter, ...(scope === "agent" ? { agentId } : {}) }, _sum: { costUsd: true },
    });
    if ((micros(steps._sum.costUsd) ?? 0n) > covered) return { balances: null };
    const limit = limits[scope];
    balances[scope] = {
      limit: limit === null || (base.limit !== null && base.limit < limit) ? base.limit : limit,
      open: base.open + (holds._sum.maximum ?? 0n), spent: base.spent + (posted._sum.actual ?? 0n),
    };
  }
  return { balances };
}

// The transition is the trusted #620 policy. No external work, retries or
// dispatch inside the transaction. Only the commit winner receives allow.
export function spendStore(authority: SpendAuthority, transaction: Transaction = tenantTx): SpendStore {
  return {
    async transact(call, action, transition) {
      const { tenantId, callId, binding } = call;
      if (currentTenantId() !== tenantId) throw new Error("Invalid spend tenant");
      return transaction(async tx => {
        await tx.spendFence.createMany({ data: [{ tenantId }], skipDuplicates: true });
        const targetRun = action === "reserve" ? authority.target(call) : null;
        const fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun, revision: { increment: 1 } } });
        const key = { tenantId, callId };
        const row = await tx.spendHold.findUnique({ where: { tenantId_callId: key } });
        const previous = prior(row);
        const at = fence.observedAt;
        const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
        const admission = action === "reserve" && !fence.halted ? await authority.admit(tx, call, start) : null;
        const view = admission && targetRun && admission.runId === targetRun ? await snapshot(tx, tenantId, admission, start) : null;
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
        } else {
          if (!row || row.state !== "open" || write.state === "open" || row.maximum !== write.maximum ||
              !await authority.reconcile(tx, call, row, write)) throw new Error("Unverified settlement");
          posted = await tx.spendHold.update({
            where: { tenantId_callId: key, state: "open", binding },
            data: { state: write.state, actual: write.actual ?? null, closedAt: at },
          });
          if (posted.actual !== null && posted.actual > posted.maximum) {
            await tx.spendFence.update({ where: { tenantId }, data: { halted: true } });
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
    },
  };
}
