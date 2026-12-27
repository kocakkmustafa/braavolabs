import { memberActivity } from "../../lib/member-activity";
/**
 * Governance Engine — Faz 6
 *
 * Centralized risk detection and safety enforcement.
 * All risk checks run between pipeline steps and can halt execution.
 */

import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { logger } from "../../lib/logger";
import { DEFAULT_GOVERNANCE_CONFIG } from "@ai-company-os/core";
import type { GovernanceConfig, RiskStopType } from "@ai-company-os/core";
import { notifyTenantUsers } from "../../services/push";
import { governanceReasonCopy } from "../../lib/notificationCopy";
import {
  checkJobScope,
  evaluateJobBudget,
  parseJobBudget,
  sumStepTokens,
} from "../run/job-budget";

import { isManagerDispatchRow, MANAGER_DISPATCH_STEP_NAME } from "../pipeline/reserved-step-names";
import { checkScopeLatch, retryOnce, stopGateEnabled, STOP_UNREADABLE, type ScopeCheck } from "./scope-stop";

export { MANAGER_DISPATCH_STEP_NAME };

/**
 * BRA-111 / BRA-111b: the hierarchical runner's `manager:dispatch` bookkeeping row is not a step of work: counting it would
 * feed the loop stop's FAILED chain and the job budget's step counter. It is recognised STRUCTURALLY (a HIERARCHICAL pipeline's
 * manager row: stepIndex 0, agentId = pipeline.managerAgentId), never by name alone: in a sequential run a step name is user
 * free text, and a name-based filter let a step called `manager:dispatch` escape the loop stop and the step/token limits.
 */
function dropManagerDispatchRows<
  R extends {
    steps: Array<{ name: string; stepIndex: number; agentId: string | null }>;
    pipeline: { pipelineType: string; managerAgentId: string | null };
  },
>(run: R) {
  return { ...run, steps: run.steps.filter((s) => !isManagerDispatchRow(s, run.pipeline)) };
}

export interface GovernanceCheckResult {
  allowed: boolean;
  stopType?: RiskStopType;
  reason?: string;
  details?: Record<string, unknown>;
}

/**
 * Run all governance checks for a given run at a given point in execution.
 */
export async function runGovernanceChecks(
  runId: string,
  callerTenantId: string,
  currentCost: number,
  config: GovernanceConfig = DEFAULT_GOVERNANCE_CONFIG,
): Promise<GovernanceCheckResult> {
  // BRA-212: the read is bound to the caller's tenant. A run of another tenant is indistinguishable from a missing one.
  const found = await prisma.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId: callerTenantId } } },
    include: {
      // No name filter here (BRA-111b): the manager row is dropped structurally below.
      steps: { orderBy: { stepIndex: "desc" } },
      pipeline: { include: { company: true } },
    },
  });

  if (!found) return { allowed: false, stopType: "hard_stop", reason: "Run not found" };
  const run = dropManagerDispatchRows(found);

  const tenantId = run.pipeline.company.tenantId;
  const companyId = run.pipeline.company.id;

  // BRA-230 / ONY-05: an engaged global Stop or agent lock refuses the run before any other check (OFF unless
  // GOVERNANCE_SCOPE_STOP). Audited and pushed like every governance stop; fails closed on an unreadable ledger.
  const latch = await checkScopeLatch(run, tenantId, companyId);
  if (!latch.allowed) {
    const result = scopeStopResult(latch);
    await reportScopeStop(tenantId, runId, result, config);
    return result;
  }

  // Run each enabled check. The job budget (BRA-P0-08) is checked first and is
  // not part of config.enabledStops: it is a per-run contract, not a tunable
  // org-wide stop, and a run with no jobBudget passes it untouched.
  const orderedChecks: Array<RiskStopType | "job_budget"> = ["job_budget", ...config.enabledStops];
  for (const stopType of orderedChecks) {
    const result = await runCheck(stopType, {
      run,
      currentCost,
      config,
      tenantId,
      companyId,
    });

    if (!result.allowed) {
      await reportGovernanceStop(tenantId, runId, stopType, result, config);
      return result;
    }
  }

  return checkMonthLimits(run.id, tenantId, currentCost, config);
}

/**
 * ENT-06 e: the monthly limits again before each step, so that a run without a budget stops there too. It has its own audit
 * action: `governance.hard_stop` would stop the run for good, this one may go on once there is room.
 */
async function checkMonthLimits(runId: string, tenantId: string, currentCost: number, config: GovernanceConfig): Promise<GovernanceCheckResult> {
  if (process.env.RUN_BUDGET_SOURCE !== "true") return { allowed: true };
  const { monthCheckEnabled, checkMonth } = await import("../spend-cap/run-budget");
  if (!monthCheckEnabled()) return { allowed: true };
  const committedMicros = Math.round(currentCost * 1_000_000);
  const month = await runWithTenant(tenantId, () => tenantTx(tx => checkMonth(tx, { tenantId, runId, needMicros: 0, committedMicros, reserve: false })))
    .catch(() => ({ ok: false as const, level: null }));
  if (month.ok) return { allowed: true };
  const result: GovernanceCheckResult = {
    allowed: false, stopType: "hard_stop",
    reason: month.level ? "Monthly spend limit reached" : "Monthly spend could not be read; run stopped (fail-closed)",
    details: { monthLimit: month.level ?? "unreadable" },
  };
  await reportGovernanceStop(tenantId, runId, "month_limit", result, config);
  return result;
}

function scopeStopResult(check: ScopeCheck): GovernanceCheckResult {
  const l = check.latch;
  return {
    allowed: false, stopType: "hard_stop", reason: check.reason,
    details: { scopeStop: l ? { latchId: l.id, resource: l.resource, resourceId: l.resourceId } : null },
  };
}

/**
 * Audited as governance.scope_stop, NOT governance.hard_stop: checkHardStop must not turn a latch refusal (or an
 * unreadable ledger) into a permanent per-run stop; once released, a retried run passes again.
 * Every refusal is audited; the push goes out once per run and latch (a retry under the same latch stays silent).
 * A refusal without a latch (unreadable ledger) always pushes: it has no identity to compare.
 */
async function reportScopeStop(
  tenantId: string,
  runId: string,
  result: GovernanceCheckResult,
  config: GovernanceConfig,
  push = true,
): Promise<void> {
  const latchId = (result.details?.scopeStop as { latchId: string } | null)?.latchId;
  if (latchId) {
    let first: boolean | undefined;
    try {
      // Refusals of one run in flight at the same instant (parallel steps, tool calls, two deliveries) wait for each other
      // here, so each sees the rows of the one before and only the first of a latch pushes.
      first = await runWithTenant(tenantId, () => tenantTx(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('scope-stop-report'), hashtext(${runId}))`;
        const earlier = await tx.activityLog.findMany({
          where: { tenantId, resource: "run", resourceId: runId, action: "governance.scope_stop" },
          select: { details: true },
        });
        const pushes = push && !earlier.some((r) => {
          const d = r.details as { pushed?: unknown; scopeStop?: { latchId?: unknown } | null } | null;
          return d?.scopeStop?.latchId === latchId && d.pushed !== false;
        });
        await tx.activityLog.create({ data: stopRow(tenantId, runId, "scope_stop", pushes ? result : { ...result, details: { ...result.details, pushed: false } }) });
        return pushes;
      }));
    } catch (err) {
      // A refusal is never lost over this: it is recorded, and pushed if asked, without the comparison.
      logger.warn({ runId, err }, "scope stop report could not be compared with earlier ones");
    }
    if (first !== undefined) return announceGovernanceStop(tenantId, runId, "scope_stop", result, config, first);
  }
  await reportGovernanceStop(tenantId, runId, "scope_stop", push ? result : { ...result, details: { ...result.details, pushed: false } }, config, push);
}

export interface ScopeStopRefusal {
  reason: string;
  /** Run status at the check: a run the fan-out already cancelled needs no second refusal. UNKNOWN = not readable. */
  runStatus: string;
  /** Audit row (with `details` added), plus the push unless `push` is false. */
  report: (opts?: { push?: boolean; details?: Record<string, unknown> }) => Promise<void>;
}

/**
 * ONY-05 b: the latch check alone, for work that starts outside runGovernanceChecks (hierarchical manager and worker
 * turns, step rerun). Null = may proceed (always while GOVERNANCE_SCOPE_STOP is off). The caller decides when to report.
 */
export async function scopeStopRefusal(runId: string, callerTenantId: string): Promise<ScopeStopRefusal | null> {
  if (!stopGateEnabled()) return null;
  const refusal = (check: ScopeCheck, runStatus: string): ScopeStopRefusal => {
    const result = scopeStopResult(check);
    return {
      reason: check.reason ?? "Global stop is engaged",
      runStatus,
      report: (opts) => reportScopeStop(
        callerTenantId, runId, { ...result, details: { ...opts?.details, ...result.details } }, DEFAULT_GOVERNANCE_CONFIG, opts?.push !== false,
      ),
    };
  };
  try {
    const run = await retryOnce(() => prisma.run.findFirst({
      where: { id: runId, pipeline: { company: { tenantId: callerTenantId } } },
      select: {
        status: true,
        ownerUserId: true,
        steps: { select: { agentId: true } },
        pipeline: { select: { companyId: true, pipelineType: true, managerAgentId: true, steps: true } },
      },
    }));
    // Not a run of this tenant: refused, and nothing is written under its id.
    if (!run) return { reason: "Run not found", runStatus: "UNKNOWN", report: async () => {} };
    const check = await checkScopeLatch(run, callerTenantId, run.pipeline.companyId);
    return check.allowed ? null : refusal(check, run.status);
  } catch (err) {
    logger.error({ runId, err }, "scope stop run unreadable; refusing");
    return refusal({ allowed: false, reason: STOP_UNREADABLE }, "UNKNOWN");
  }
}

/** Log the risk event, warn, and push to the tenant's devices. */
async function reportGovernanceStop(
  tenantId: string,
  runId: string,
  stopType: StopKind,
  result: GovernanceCheckResult,
  config: GovernanceConfig,
  push = true,
): Promise<void> {
  // Log the risk event
  await prisma.activityLog.create({ data: stopRow(tenantId, runId, stopType, result) });
  announceGovernanceStop(tenantId, runId, stopType, result, config, push);
}

type StopKind = RiskStopType | "job_budget" | "scope_stop" | "month_limit";

const stopRow = (tenantId: string, runId: string, stopType: StopKind, result: GovernanceCheckResult) => ({
  tenantId,
  actor: "governance",
  action: `governance.${stopType}`,
  resource: "run",
  resourceId: runId,
  details: {
    reason: result.reason,
    stopType: result.stopType,
    ...result.details,
  } as Prisma.InputJsonObject,
});

/** After the audit row: the server log and, unless `push` is false, the tenant's devices. */
function announceGovernanceStop(
  tenantId: string, runId: string, stopType: StopKind, result: GovernanceCheckResult, config: GovernanceConfig, push: boolean,
): void {
  logger.warn(
    { runId, stopType, reason: result.reason },
    "Governance check failed",
  );

  if (!push) return;

  // Push to mobile companion app — `risks` pref defaults to ON
  // because cost anomalies / runaway loops are exactly what users
  // want to know about while away from their desk.
  const reasonCopy = governanceReasonCopy(result, typeof result.details?.threshold === "number" && typeof result.details.budget === "number"
    ? Math.round((result.details.threshold / result.details.budget) * 100) / 100 : config.costAnomalyThreshold);
  notifyTenantUsers(tenantId, "risk", {
    title: `Risk halted a run · ${stopType}`,
    // The whole team gets it, also people outside the company: an agent lock is said without the agent's name.
    body: (result.details?.scopeStop as { resource?: string } | null | undefined)?.resource === "agent"
      ? "An agent lock is engaged" : result.reason ?? "A safety stop fired",
    data: { kind: "risk", id: runId, stopType },
    localized: {
      title: "push.riskTitle",
      body: reasonCopy?.key ?? (result.reason ? undefined : "push.riskFallback"),
      parameters: { ...reasonCopy?.parameters, stopType },
    },
  }).catch(() => {});
}

/**
 * Job-budget-only check (BRA-P0-08). The HIERARCHICAL runner uses it for its FINAL strict check
 * (an overshoot of the job budget after the last delegation); since BRA-111 it runs the full
 * runGovernanceChecks (job budget + the five risk stops) before each delegation. Inert (allowed)
 * for a run with no jobBudget and no scope mismatch. Same fail-closed rules and same audit/push on a stop.
 */
export async function runJobBudgetCheck(
  runId: string,
  callerTenantId: string,
  currentCost: number,
  config: GovernanceConfig = DEFAULT_GOVERNANCE_CONFIG,
  opts: { finalCheck?: boolean } = {},
): Promise<GovernanceCheckResult> {
  // BRA-212: the read is bound to the caller's tenant. A run of another tenant is indistinguishable from a missing one.
  const found = await prisma.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId: callerTenantId } } },
    include: {
      // No name filter here (BRA-111b): the manager row is dropped structurally below.
      steps: { orderBy: { stepIndex: "desc" } },
      pipeline: { include: { company: true } },
    },
  });
  if (!found) return { allowed: false, stopType: "hard_stop", reason: "Run not found" };
  const run = dropManagerDispatchRows(found);

  const tenantId = run.pipeline.company.tenantId;
  const result = checkJobBudget({ run, currentCost, config, tenantId, companyId: run.pipeline.company.id, finalCheck: opts.finalCheck });
  if (!result.allowed) await reportGovernanceStop(tenantId, runId, "job_budget", result, config);
  return result;
}

export interface CheckContext {
  /** Final check after the work finished: only an OVERSHOOT of the job budget stops (BRA-P0-08). */
  finalCheck?: boolean;
  run: any;
  currentCost: number;
  config: GovernanceConfig;
  tenantId: string;
  companyId: string;
}

async function runCheck(
  stopType: RiskStopType | "job_budget",
  ctx: CheckContext,
): Promise<GovernanceCheckResult> {
  switch (stopType) {
    case "job_budget":
      return checkJobBudget(ctx);
    case "cost_anomaly_stop":
      return checkCostAnomaly(ctx);
    case "loop_stop":
      return checkLoopDetection(ctx);
    case "spam_stop":
      return checkSpamProtection(ctx);
    case "brand_violation_stop":
      return checkBrandViolation(ctx);
    case "hard_stop":
      return checkHardStop(ctx);
    default:
      return { allowed: true };
  }
}

/**
 * Job budget (BRA-P0-08): per-run ceilings on USD / tokens / steps / time /
 * retries plus the tenant+workspace gate. Fail-closed: a malformed stored
 * budget or a scope mismatch stops the run. No jobBudget and no scope
 * disagreement → allowed (legacy behaviour).
 */
export function checkJobBudget(ctx: CheckContext): GovernanceCheckResult {
  const result = jobBudgetResult(ctx);
  // The work was done and paid when this was found: the record says so beside the reason (spend-cap/refusal-mark.ts).
  return result.allowed || !ctx.finalCheck ? result : { ...result, details: { ...result.details, finalCheck: true } };
}

function jobBudgetResult(ctx: CheckContext): GovernanceCheckResult {
  const run = ctx.run;
  const scope = checkJobScope({
    runTenantId: run.tenantId,
    ownerTenantId: ctx.tenantId,
    runWorkspaceId: run.workspaceId,
    ownerWorkspaceId: ctx.companyId,
  });
  if (!scope.ok) {
    return { allowed: false, stopType: "hard_stop", reason: scope.reason, details: { jobBudget: "scope" } };
  }

  const parsed = parseJobBudget(run.jobBudget);
  if (!parsed.ok) {
    return {
      allowed: false,
      stopType: "hard_stop",
      reason: "Job budget is invalid; run stopped (fail-closed)",
      details: { jobBudget: "invalid", error: parsed.error },
    };
  }
  if (!parsed.budget) return { allowed: true };

  const startedAt = run.startedAt ? new Date(run.startedAt).getTime() : null;
  const steps: Array<{ status: string; promptTokens?: number | null; completionTokens?: number | null }> = run.steps ?? [];
  const verdict = evaluateJobBudget(
    parsed.budget,
    {
      usd: ctx.currentCost,
      tokens: sumStepTokens(steps),
      steps: steps.filter((s) => s.status === "COMPLETED").length,
      elapsedMs: startedAt === null ? 0 : Math.max(0, Date.now() - startedAt),
      retries: run.retryCount ?? 0,
    },
    { strict: ctx.finalCheck === true },
  );
  if (verdict.action !== "stop") return { allowed: true };
  return {
    allowed: false,
    stopType: "hard_stop",
    reason: verdict.reason ?? "Job budget exhausted",
    details: { jobBudget: "exhausted", stopped: verdict.stopped, dimensions: verdict.dimensions },
  };
}

/**
 * Cost anomaly: run cost exceeds the allowed share of its budget. ENT-06 b: a budget written at admission (it has a
 * `run.budget` record) is money the run may use, so its stop is "more than 20% over budget" (CLAUDE.md rule 8). The
 * record decides, not the flag: a run admitted before the flag went off keeps its rule. Any other budget keeps the old share.
 * ENT-06 c: one failed read is read again, so it does not stop a healthy run; two leave the old, stricter share, because a
 * failed read never raises a limit.
 */
async function checkCostAnomaly(ctx: CheckContext): Promise<GovernanceCheckResult> {
  const budget = Number(ctx.run.budgetUsd ?? 0);
  if (budget <= 0) return { allowed: true };

  const old = ctx.config.costAnomalyThreshold;
  if (ctx.currentCost <= budget * old) return { allowed: true };
  const admitted = await retryOnce(() => prisma.activityLog.findFirst({
    where: { tenantId: ctx.tenantId, resource: "run", resourceId: ctx.run.id, action: "run.budget" }, select: { id: true },
  })).catch(() => "unreadable" as const);
  if (admitted === "unreadable") logger.warn({ runId: ctx.run.id }, "run.budget record unreadable: the stricter cost anomaly share applies");
  const share = admitted && admitted !== "unreadable" ? 1 + old : old;
  const threshold = budget * share;
  if (ctx.currentCost > threshold) {
    return {
      allowed: false,
      stopType: "cost_anomaly_stop",
      reason: `Run cost $${ctx.currentCost.toFixed(4)} exceeds ${(share * 100).toFixed(0)}% of budget ($${budget.toFixed(2)})`,
      details: { currentCost: ctx.currentCost, budget, threshold, ...(admitted === "unreadable" ? { budgetRecord: admitted } : {}) },
    };
  }
  return { allowed: true };
}

/**
 * Loop detection: N consecutive failed steps.
 */
function checkLoopDetection(ctx: CheckContext): GovernanceCheckResult {
  const maxFailures = ctx.config.maxConsecutiveFailures;
  const recentSteps = ctx.run.steps.slice(0, maxFailures);

  if (
    recentSteps.length >= maxFailures &&
    recentSteps.every((s: any) => s.status === "FAILED")
  ) {
    return {
      allowed: false,
      stopType: "loop_stop",
      reason: `${maxFailures} consecutive step failures detected`,
      details: { consecutiveFailures: maxFailures },
    };
  }
  return { allowed: true };
}

/**
 * Spam protection: check if outreach to same target exceeds limit.
 */
async function checkSpamProtection(ctx: CheckContext): Promise<GovernanceCheckResult> {
  // Check tool calls for outreach-related tools in this run
  const outreachCalls = await prisma.toolCall.findMany({
    where: {
      runStep: { runId: ctx.run.id },
      toolName: { in: ["send_email", "send_message", "outreach"] },
    },
    select: { input: true },
  });

  // Group by target
  const targetCounts = new Map<string, number>();
  for (const call of outreachCalls) {
    const input = call.input as any;
    const target = input?.to ?? input?.email ?? input?.target;
    if (target) {
      targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1);
    }
  }

  for (const [target, count] of targetCounts) {
    if (count >= ctx.config.maxUnansweredOutreach) {
      return {
        allowed: false,
        stopType: "spam_stop",
        reason: `${count} unanswered outreach messages to ${target}`,
        details: { target, count, limit: ctx.config.maxUnansweredOutreach },
      };
    }
  }

  return { allowed: true };
}

/**
 * Brand violation: check for flagged content patterns.
 */
async function checkBrandViolation(ctx: CheckContext): Promise<GovernanceCheckResult> {
  // Check recent tool call outputs for brand violations
  const recentOutputs = await prisma.toolCall.findMany({
    where: {
      runStep: { runId: ctx.run.id },
      toolName: { in: ["generate_post", "create_draft"] },
    },
    select: { output: true },
    orderBy: { createdAt: "desc" },
    take: 5,
  });

  // Brand-safety patterns. Multilingual coverage so Turkish-content
  // pipelines (significant share of beta tenants) don't bypass the gate.
  // Categories:
  //   1. Defamation / negative competitor framing
  //   2. Get-rich-quick / financial scam language
  //   3. Risk-free / guaranteed-return claims (regulatory: SPK, FTC)
  //   4. Adult / illegal solicitation
  //   5. Hate speech / discrimination markers
  // Patterns deliberately conservative — false positives are auto-resumable
  // by the user via approval flow; false negatives ship spam to the world.
  const BLOCKED_PATTERNS = [
    // ── English ─────────────────────────────────────────────────────────
    /\b(competitor|lawsuit|scandal|fraud|scammer)\b/i,
    /\b(guaranteed returns?|get rich (quick|fast)|risk[\s-]?free profit)\b/i,
    /\b(free money|no risk|easy money|passive income guarantee)\b/i,
    /\b(buy now or miss out|act fast.*expires)\b/i,
    /\b(cure[s]? cancer|FDA approved.*(?!by)|clinically proven)\b/i,
    /\b(exclusive.*?one[\s-]?time only)\b/i,
    /\b(make \$?\d+k? in \d+ (days?|weeks?))\b/i,

    // ── Turkish ─────────────────────────────────────────────────────────
    /\b(rakip|dolandırıcı|skandal|dava|hile)\b/i,
    /\b(garanti(li)? (kazanç|kar)|risksiz (kazanç|kar))\b/i,
    /\b(kolay para|bedava para|sıfır risk)\b/i,
    /\b(hemen al(ma(yın)?|sın)?|kaç(ı|ır)\w* fırsat|son şans|stoklar tükeniyor)\b/i,
    /\b(\d+ (gün|hafta|ay) içinde \d+\s*(tl|usd|\$|₺))\b/i,
    /\b(bedava bitcoin|bedava kripto)\b/i,

    // ── Hate / discriminatory markers (multilingual) ────────────────────
    /\b(retard(ed)?|spaz|n[i1]gger|f[a4]g(g[o0]t)?|kike|chink|wetback)\b/i,

    // ── Adult / explicit ────────────────────────────────────────────────
    /\b(porn|xxx|escort service|onlyfans link)\b/i,
  ];

  for (const call of recentOutputs) {
    const output = JSON.stringify(call.output ?? "");
    for (const pattern of BLOCKED_PATTERNS) {
      if (pattern.test(output)) {
        return {
          allowed: false,
          stopType: "brand_violation_stop",
          reason: `Content flagged for brand safety: matched pattern "${pattern.source}"`,
          details: { pattern: pattern.source },
        };
      }
    }
  }

  return { allowed: true };
}

/** Was this run ended by a hard stop? Its record tells it apart from every other FAILED run. */
export async function hardStopped(tenantId: string, runId: string): Promise<boolean> {
  return !!(await prisma.activityLog.findFirst({ where: { tenantId, resourceId: runId, action: "governance.hard_stop" } }));
}

/**
 * Hard stop: check if run was manually flagged for stop.
 */
async function checkHardStop(ctx: CheckContext): Promise<GovernanceCheckResult> {
  if (await hardStopped(ctx.tenantId, ctx.run.id)) {
    return {
      allowed: false,
      stopType: "hard_stop",
      reason: "Run was manually stopped by governance policy",
    };
  }

  return { allowed: true };
}

/**
 * Get governance config for a company (uses defaults for now, configurable in future).
 */
export async function getGovernanceConfig(
  _companyId: string,
): Promise<GovernanceConfig> {
  // Future: load per-company overrides from DB
  return { ...DEFAULT_GOVERNANCE_CONFIG };
}

/**
 * Get summary of risk events for a tenant.
 */
export async function getRiskSummary(actor: { tenantId: string; userId: string }): Promise<{
  total: number;
  byType: Record<string, number>;
  recent: any[];
}> {
  const { logs: events } = await memberActivity(actor, { kind: "governance", limit: 100 });
  const byType: Record<string, number> = {};
  for (const e of events) {
    const type = e.action.replace("governance.", "");
    byType[type] = (byType[type] ?? 0) + 1;
  }

  return {
    total: events.length,
    byType,
    recent: events.slice(0, 20),
  };
}
