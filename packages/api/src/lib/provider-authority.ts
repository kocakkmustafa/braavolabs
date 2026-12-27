// Production ProviderAuthority for the founder spending policy (2026-12-20).
// Design and decision record: modules/spend-cap/spend-policy.md.
//
// Only a customer's own key is metered through the reservation path: the
// company's (tenant-key) or the run owner's (member-key, EKP-03 c). The
// platform route is refused (constant cap 0 = OFF), local endpoints are exempt
// and never reach here, and an unpriced model is handled by the caller before
// reservation (allowed only when no customer budget is set, cost recorded as
// unknown). This module performs no I/O to a provider by itself: the agent loop
// supplies the dialer for each turn.
import type { AIProvider, Prisma } from "@prisma/client";
import type { ChatCompletionResult } from "../services/ai-client";
import { mintSingleSend, reachedWire, type SingleSend } from "./single-send";
import type { ProviderAuthority, Attempt } from "./provider-reservation";
import type { Admission } from "./spend-store";
import type { Call } from "../modules/spend-cap/reservation";
import { cacheTokens, isMeteredRoute, routeOf, validBound, worstCaseMicros, settledMicros, type CacheTokens, type CallBound } from "../modules/spend-cap/route-policy";
import { validateBudgetInput } from "../modules/company/budget";
import { parseJobBudget } from "../modules/run/job-budget";
import { mayWork } from "../modules/run/rerun-stand";
import { SPEND_ACTION, SPEND_READ_CAP, sumRecordedSpend } from "../modules/approval/paid-spend";
import { clientUsage, type ClientUsage } from "./usage-report-store";

type Tx = Prisma.TransactionClient;
export type Permit = Readonly<Attempt & { maximum: bigint; expiresAt: number }>;
/** Sends exactly one request carrying `token` (see lib/single-send). */
export type Dialer = (permit: Permit, payload: readonly unknown[], token: SingleSend) => Promise<ChatCompletionResult>;
export interface DialingAuthority extends ProviderAuthority {
  /** The same authority (shared journal) sending through this turn's credential route. */
  withDialer(dial: Dialer): ProviderAuthority;
}

/** A permit must be used promptly; a stale approval is re-taken, not sent. */
export const PERMIT_TTL_MS = 120_000;
const JOURNAL_LIMIT = 10_000;
/** Run ids read per page for period coverage (also the bind-parameter chunk). */
const RUN_PAGE = 5_000;
/** Company rows read for a tenant-wide budget check; more counts as "budget set". */
const COMPANY_READ_CAP = 1_000;

type Sent = { binding: string; model: string; outside: Admission["outside"];
  usage?: { inputTokens: number; outputTokens: number } & CacheTokens | "incomplete" | "no-wire" };

/**
 * Proven no charge: the request never reached the network layer (the
 * transport marks the token right before it sends), or the provider refused it
 * with a definite 4xx (408 excluded: a timeout may have been processed), or with
 * the 400 "no tools with this model", which has a name of its own. The same
 * refusal rule the paid-tool path uses.
 */
export function noChargeFailure(err: unknown, token: SingleSend): boolean {
  if (!reachedWire(token)) return true;
  const status = (err as { name?: unknown; status?: unknown } | null);
  if (status?.name === "ToolsUnsupportedError") return true;
  return status?.name === "ProviderHttpError" && typeof status.status === "number" &&
    status.status >= 400 && status.status < 500 && status.status !== 408;
}

const toMicros = (value: unknown): bigint | null => {
  if (value == null) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(Math.round(amount * 1e6))) {
    throw new Error("Invalid spend amount");
  }
  return BigInt(Math.round(amount * 1e6));
};
const max = (...values: bigint[]) => values.reduce((a, b) => (b > a ? b : a), 0n);

/** Optional project budget: Pipeline.config.monthlyBudgetUsd, same validation as the company budget. */
function projectLimit(config: unknown): bigint | null {
  const raw = (config as Record<string, unknown> | null)?.monthlyBudgetUsd;
  if (raw == null) return null;
  const parsed = validateBudgetInput(raw);
  if (!parsed.ok) throw new Error("Invalid project budget");
  return toMicros(parsed.value);
}

/**
 * Spend already recorded outside spend holds (legacy run and step costs,
 * paid tools) for each scope, measured with the same filters spend-store's
 * coverage check uses, so pre-governance spend counts against a budget
 * instead of being treated as free. Never negative, never an estimate.
 * Known-cost usage reports from executors holding the customer's key
 * (usage_reports, MAL-01 b) are added per scope: that spend never passed a
 * spend hold, so it is not inside `covered`.
 */
async function outsideLedger(tx: Tx, tenantId: string, ids: { companyId: string; projectId: string; agentId: string; runId: string },
    start: Date, projectBudget: bigint | null, client: ClientUsage): Promise<NonNullable<Admission["outside"]>> {
  const { companyId, projectId, agentId, runId } = ids;
  const tools = await tx.activityLog.findMany({
    where: { tenantId, resourceId: runId, resource: "run", action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust] } },
    select: { id: true, action: true, details: true }, take: SPEND_READ_CAP,
  });
  const recorded = sumRecordedSpend(tools, { tenantId, runId });
  if (tools.length === SPEND_READ_CAP || recorded.micros === Number.MAX_SAFE_INTEGER) throw new Error("Incomplete tool ledger");
  const filters = { tenant: {}, company: { companyId }, project: { projectId }, agent: { agentId }, run: { runId }, job: { runId } };
  // Runs created this period: their settled holds are already inside run/step costs.
  // Read in pages (no fixed ceiling): the id list also feeds the chunked hold sums below.
  const periodRunIds: string[] = [];
  for (let cursor: string | undefined; ;) {
    const page = await tx.run.findMany({
      where: { pipeline: { company: { tenantId } }, createdAt: { gte: start } }, select: { id: true },
      orderBy: { id: "asc" }, take: RUN_PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const r of page) periodRunIds.push(r.id);
    if (page.length < RUN_PAGE) break;
    cursor = page[page.length - 1].id;
  }
  const chunks: string[][] = [];
  for (let i = 0; i < periodRunIds.length; i += RUN_PAGE) chunks.push(periodRunIds.slice(i, i + RUN_PAGE));
  const result: Record<string, { limit: bigint | null; spent: bigint; open: bigint }> = {};
  for (const scope of ["tenant", "company", "project", "agent", "run", "job"] as const) {
    const lifetime = scope === "run" || scope === "job";
    // Same population as the run/step sums below: lifetime for run/job, runs created
    // this period otherwise. A late settlement of an older run is added by the
    // spend store's own posted sum, never subtracted from this period's legacy cost.
    let covered = 0n;
    for (const ids of lifetime ? [null] : chunks) {
      const posted = await tx.spendHold.aggregate({
        where: { tenantId, ...filters[scope], state: "settled", ...(ids ? { runId: { in: ids } } : {}) },
        _sum: { actual: true },
      });
      covered += posted._sum.actual ?? 0n;
    }
    const runFilter = {
      pipeline: { company: { tenantId }, ...(scope === "company" ? { companyId } : {}) },
      ...(scope === "project" ? { pipelineId: projectId } : {}),
      ...(lifetime ? { id: runId } : { createdAt: { gte: start } }),
    };
    const runs = scope === "agent" ? 0n
      : toMicros((await tx.run.aggregate({ where: runFilter, _sum: { costUsd: true } }))._sum.costUsd) ?? 0n;
    const steps = toMicros((await tx.runStep.aggregate({
      where: { run: runFilter, ...(scope === "agent" ? { agentId } : {}) }, _sum: { costUsd: true },
    }))._sum.costUsd) ?? 0n;
    const legacy = max(runs, steps) - covered;
    const spent = max(legacy, lifetime ? BigInt(recorded.micros) : 0n) + client[scope === "job" ? "run" : scope];
    result[scope] = { limit: scope === "project" ? projectBudget : null, spent, open: 0n };
  }
  const periodStartMs = start.getTime();
  return {
    ...result,
    company: { ...result.company, tenantId, scope: "company", scopeId: companyId, periodStartMs },
    project: { ...result.project, tenantId, scope: "project", scopeId: projectId, periodStartMs },
    agent: { ...result.agent, tenantId, scope: "agent", scopeId: agentId, periodStartMs },
  } as NonNullable<Admission["outside"]>;
}

/**
 * True when the customer set any budget that applies to this step: tenant,
 * company, project (pipeline), task (run budget or job budget) and, when the
 * step is named, its agent. Unreadable or malformed budget data counts as set
 * (fail closed).
 */
export async function customerBudgetSet(tx: Tx,
    scope: { tenantId: string; runId: string; companyId: string; runStepId?: string }): Promise<boolean> {
  const { tenantId, runId, companyId, runStepId } = scope;
  const run = await tx.run.findFirst({
    where: { id: runId, pipeline: { companyId, company: { tenantId } } },
    select: { budgetUsd: true, jobBudget: true, pipeline: { select: { config: true, company: { select: { config: true } } } } },
  });
  if (!run) return true;
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  if (!tenant) return true;
  if (runStepId) {
    const step = await tx.runStep.findFirst({
      where: { id: runStepId, runId, run: { pipeline: { companyId, company: { tenantId } } } },
      select: { agent: { select: { monthlyBudgetUsd: true } } },
    });
    if (!step || (step.agent && step.agent.monthlyBudgetUsd !== null)) return true;
  }
  const job = parseJobBudget(run.jobBudget);
  const company = (run.pipeline.company.config as Record<string, unknown> | null)?.monthlyBudgetUsd;
  const project = (run.pipeline.config as Record<string, unknown> | null)?.monthlyBudgetUsd;
  return !job.ok || job.budget?.maxUsd != null || run.budgetUsd !== null || tenant.monthlyBudgetUsd !== null ||
    company != null || project != null;
}

/**
 * True when any tenant-wide customer budget is set: the tenant's monthly
 * budget or any company's monthly budget. Used where no run exists to hold
 * against (research, compare, cascade outside a pipeline step): such a call
 * cannot be counted against a budget yet, so it proceeds only when none is
 * set. Unreadable or too many rows count as set (fail closed).
 *
 * Research, compare and chat do not use this: they take a hold of their own
 * (lib/session-call-hold.ts). It answers for calls that name no session. Their
 * spend is not read here: with a budget set the answer is already "refuse",
 * and without a hold parallel calls would each see the same free room.
 */
export async function tenantBudgetSet(tx: Tx, tenantId: string): Promise<boolean> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  if (!tenant || tenant.monthlyBudgetUsd !== null) return true;
  const companies = await tx.company.findMany({ where: { tenantId }, select: { config: true }, take: COMPANY_READ_CAP + 1 });
  if (companies.length > COMPANY_READ_CAP) return true;
  return companies.some(c => (c.config as Record<string, unknown> | null)?.monthlyBudgetUsd != null);
}

/**
 * Build the production authority. One journal per authority: approval,
 * single-use send and receipt for a callId all go through it.
 */
export function tenantKeyProviderAuthority(options: { now?: () => number } = {}): DialingAuthority {
  const now = options.now ?? Date.now;
  const journal = new Map<string, Sent>();
  const sent = new Set<string>();
  const closed = new Set<string>();
  const key = (tenantId: string, callId: string) => `${tenantId}\u0000${callId}`;
  const remember = (k: string, value: Sent) => {
    if (journal.size >= JOURNAL_LIMIT) journal.delete(journal.keys().next().value as string);
    journal.set(k, value);
  };

  const base: ProviderAuthority = {
    async approved(tx, attempt, period) {
      const { tenantId, runId, stepId, companyId, provider, model, source, callId, binding } = attempt;
      // Platform route: cap 0 = OFF. Local and subscription routes are not metered here.
      const route = routeOf(source, provider);
      if (!isMeteredRoute(route)) return null;
      const bound = (attempt as Attempt & { bound?: CallBound }).bound;
      if (!validBound(bound)) return null;
      const maximum = worstCaseMicros(model, bound);
      if (maximum === null) return null;
      const step = await tx.runStep.findFirst({
        where: { id: stepId, runId, status: "RUNNING",
          run: { pipeline: { companyId, company: { tenantId, status: "ACTIVE" } } } },
        select: { agentId: true, startedAt: true, run: { select: { status: true, completedAt: true, pipelineId: true, ownerUserId: true, pipeline: { select: { config: true } } } } },
      });
      if (!step?.agentId || !step.startedAt || !mayWork(attempt.rerun, step.run)) return null;
      // The credential of exactly this route must exist, neither stands in for the other. The key itself is never read here.
      const owner = step.run.ownerUserId;
      const credential = route === "member-key" ? owner && await tx.memberProviderKey.findFirst({
        where: { tenantId, provider: provider as AIProvider,
          membership: { tenantId, companyId, userId: owner, company: { tenantId }, user: { tenantId } } },
        select: { membershipId: true },
      }) : await tx.userAIConfig.findFirst({
        where: { tenantId, provider: provider as AIProvider, encryptedApiKey: { not: null } }, select: { id: true },
      });
      if (!credential) return null;
      let outside: NonNullable<Admission["outside"]>;
      try {
        const ids = { companyId, projectId: step.run.pipelineId, agentId: step.agentId, runId };
        const client = await clientUsage(tx, tenantId, ids, period);
        // A client-reported call of unknown, unsettled cost this period: with a customer budget set the
        // spend cannot be measured, so the budget cannot be honored (unknown is never zero).
        if (client.unknownCostCalls > 0 && await customerBudgetSet(tx, { tenantId, runId, companyId, runStepId: stepId })) return null;
        outside = await outsideLedger(tx, tenantId, ids, period, projectLimit(step.run.pipeline.config), client);
      } catch {
        return null;
      }
      remember(key(tenantId, callId), { binding, model, outside });
      return {
        tenantId, callId, binding, approved: true as const, expiresAt: now() + PERMIT_TTL_MS,
        runId, stepId, claimAt: step.startedAt, agentId: step.agentId, companyId, projectId: step.run.pipelineId,
        model, ...(route === "member-key" ? { keySource: "member" as const, payer: "member" as const }
          : { keySource: "tenant" as const, payer: "tenant" as const }), maximum, outside,
      };
    },
    async sendBounded() {
      throw new Error("No dialer bound for this turn");
    },
    // Approved here but never handed to a dialer, or refused before the wire:
    // proven no charge. Closing the key makes any later send refuse.
    async noCharge(call: Call) {
      const k = key(call.tenantId, call.callId);
      const entry = journal.get(k);
      if (!entry || entry.binding !== call.binding || (sent.has(k) && entry.usage !== "no-wire" && !closed.has(k))) return false;
      closed.add(k);
      sent.add(k);
      return true;
    },
    async receipt(call: Call) {
      const k = key(call.tenantId, call.callId);
      const entry = journal.get(k);
      if (entry && entry.binding === call.binding && closed.has(k)) {
        return { tenantId: call.tenantId, callId: call.callId, binding: call.binding, outside: entry.outside,
          kind: "proven-no-charge" as const };
      }
      // Lost response, missing or incomplete usage: pending. The hold stays open at its worst case.
      if (!entry || entry.binding !== call.binding || typeof entry.usage !== "object") return null;
      const actual = settledMicros(entry.model, entry.usage.inputTokens, entry.usage.outputTokens, entry.usage);
      if (actual === null) return null;
      return { tenantId: call.tenantId, callId: call.callId, binding: call.binding, outside: entry.outside,
        kind: "final" as const, actual, inputTokens: entry.usage.inputTokens, outputTokens: entry.usage.outputTokens };
    },
  };

  return {
    ...base,
    withDialer(dial: Dialer): ProviderAuthority {
      return {
        approved: base.approved,
        receipt: base.receipt,
        noCharge: base.noCharge,
        async sendBounded(permit, payload) {
          const k = key(permit.tenantId, permit.callId);
          const entry = journal.get(k);
          // Our gateway: expired permit, unapproved or changed request, or a second send of the same callId is refused before sending.
          if (permit.expiresAt <= now() || !entry || entry.binding !== permit.binding || entry.model !== permit.model ||
              !isMeteredRoute(routeOf(permit.source, permit.provider)) || sent.has(k)) {
            throw new Error("Provider send refused by gateway");
          }
          sent.add(k);
          if (sent.size > JOURNAL_LIMIT) sent.delete(sent.values().next().value as string);
          let result: ChatCompletionResult;
          const token = mintSingleSend();
          try {
            result = await dial(permit, payload, token);
          } catch (err) {
            if (noChargeFailure(err, token)) remember(k, { ...entry, usage: "no-wire" });
            throw err;
          }
          const usage = result.usageIncomplete || !Number.isSafeInteger(result.inputTokens) || !Number.isSafeInteger(result.outputTokens) ||
            result.inputTokens < 0 || result.outputTokens < 0
            ? "incomplete" as const : { inputTokens: result.inputTokens, outputTokens: result.outputTokens, ...cacheTokens(result) };
          remember(k, { ...entry, usage });
          return result;
        },
      };
    },
  };
}
