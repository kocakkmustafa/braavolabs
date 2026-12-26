// MAL-01 (EK1-04 follow-up): the hold of one paid call the SERVER makes outside
// a pipeline run: research, compare and chat (cascade). Table
// spend_session_holds, kinds `research`, `compare`, `cascade`. Rules:
// modules/spend-cap/session-holds.md.
//
// The hold is written before the send, under the tenant's spend fence, so
// parallel calls never see the same free room. It is taken also while no budget
// is set: a budget set later the same month then finds the spend. After the
// answer it closes at the priced usage. When the usage cannot be trusted (none
// reported, another model answered, a provider that hides a part, a lost
// answer) it closes at its maximum: never low, never open for ever. Only a
// proven no-charge cancels it. A crash leaves it open and the hourly sweep
// closes it at the maximum. Nothing here sends anything.
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { LOCAL_PROVIDERS, type AIProviderType, type ChatCompletionResult } from "../services/ai-client";
import { samePricedModel, settledMicros, worstCaseMicros, type CallBound } from "../modules/spend-cap/route-policy";
import { platformExposure } from "../modules/jobs/goal-budget-check";
import { parseJobBudget } from "../modules/run/job-budget";
import { clientUsage, takeFence } from "./usage-report-store";
import { HOLD_ACTION, HOLD_RESOURCE, holdResourceId } from "./session-hold-ledger";
import { closeHold, limitsOf, noBudget, type UsedTokens } from "./session-hold-store";
import { noChargeFailure } from "./provider-authority";
import { SpendBlocked } from "./provider-reservation";
import type { SingleSend } from "./single-send";
import { tenantTx } from "./db";
import { logger } from "./logger";
import { runWithTenant } from "./tenant-context";

type Tx = Prisma.TransactionClient;

/** What a call without a run belongs to. Set by the server, never taken from a request as it is. */
export type CallSession = Readonly<{
  kind: "research" | "compare" | "cascade";
  id: string;
  /** Checked by the caller: the person may use this company. Left out: the tenant's budget only. */
  companyId?: string;
  /** The person who started it, when there is one. */
  userId?: string;
  /** The run step that started it: that run's own budgets cannot see this call. */
  runStepId?: string;
  /** The chat ledger's id of this call, so both records name the same call. First send only. */
  callId?: string;
}>;
type Call = Readonly<{ provider: AIProviderType; model: string; bound: CallBound }>;
/** `callId` null: the price is unknown and no budget is set, so nothing can be held. */
export type SessionHold = Readonly<{ tenantId: string; session: CallSession; call: Call; callId: string | null; maximum: bigint }>;

export const UNKNOWN_COST_ACTION = "session.call.cost-unknown";
export const REFUSED_ACTION = "session.call.refused";
/** Refusals written down per person and day; the call is refused all the same. */
export const DAILY_REFUSED_ROWS = 200;
/** Gemini bills thinking tokens the transport does not report: an amount from its counts would be low. */
const PARTIAL_USAGE: ReadonlySet<string> = new Set(["GOOGLE"]);

const inTenant = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) => runWithTenant(tenantId, () => tenantTx(fn));

/** A budget of the run that started this work (task, project or agent). It is measured per run, and this call has none. */
async function originBudgetSet(tx: Tx, tenantId: string, runStepId: string): Promise<boolean> {
  const step = await tx.runStep.findFirst({
    where: { id: runStepId, run: { pipeline: { company: { tenantId } } } },
    select: { agent: { select: { monthlyBudgetUsd: true } },
      run: { select: { budgetUsd: true, jobBudget: true, pipeline: { select: { config: true } } } } },
  });
  if (!step) return true;
  const job = parseJobBudget(step.run.jobBudget);
  const project = (step.run.pipeline.config as Record<string, unknown> | null)?.monthlyBudgetUsd;
  return !job.ok || job.budget?.maxUsd != null || step.run.budgetUsd !== null || project != null ||
    (step.agent !== null && step.agent.monthlyBudgetUsd !== null);
}

/** The held amount, null when nothing can be held, or why the call may not go out (`tenant` and `company` name the budget that is reached). */
async function admit(tx: Tx, tenantId: string, session: CallSession, call: Call, callId: string): Promise<bigint | null | string> {
  const { companyId } = session;
  const at = await takeFence(tx, tenantId);
  const fence = await tx.spendFence.findUnique({ where: { tenantId }, select: { halted: true } });
  if (!fence || fence.halted) return "halted";
  if (companyId && !await tx.company.findFirst({ where: { id: companyId, tenantId, status: "ACTIVE" }, select: { id: true } })) return "company-inactive";
  if (session.runStepId && await originBudgetSet(tx, tenantId, session.runStepId)) return "run-budget";
  const limits = await limitsOf(tx, tenantId, companyId);
  if (typeof limits === "string") return limits;
  const maximum = LOCAL_PROVIDERS.has(call.provider) ? null : worstCaseMicros(call.model, call.bound);
  if (maximum === null) return noBudget(limits) ? null : "price-unknown";
  if (!noBudget(limits)) {
    const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
    const client = await clientUsage(tx, tenantId, { companyId: companyId ?? "", projectId: "", agentId: "", runId: "" }, start);
    if (client.unknownCostCalls > 0) return "unknown-cost";
    if (limits.tenant !== null && await platformExposure(tx, tenantId, null, start) + client.tenant + maximum > limits.tenant) return "tenant";
    if (limits.company !== null && await platformExposure(tx, tenantId, companyId!, start) + client.company + maximum > limits.company) return "company";
  }
  const { kind, id, userId } = session;
  const binding = `sc1:${createHash("sha256").update(JSON.stringify([tenantId, kind, id, companyId ?? null, userId ?? null, callId,
    call.provider, call.model, call.bound.inputBytes, call.bound.messageCount, call.bound.maxOutputTokens])).digest("hex")}`;
  await tx.spendSessionHold.create({ data: { tenantId, callId, userId: userId ?? null, binding, companyId: companyId ?? null, sessionKind: kind,
    sessionId: id, model: call.model, keySource: "tenant", payer: "tenant", maximum, state: "open" } });
  await tx.activityLog.create({ data: { tenantId, actor: userId ?? "system", action: HOLD_ACTION.reserve, resource: HOLD_RESOURCE,
    resourceId: holdResourceId(callId), createdAt: at, details: { companyId: companyId ?? null, sessionKind: kind, sessionId: id,
      provider: call.provider, model: call.model, maximumMicros: maximum.toString() } } });
  return maximum;
}

/** Why a call was not sent, without its content. Call under the fence that refused it. */
async function traceRefusal(tx: Tx, tenantId: string, session: CallSession, call: Call, reason: string): Promise<void> {
  const row = { tenantId, actor: session.userId ?? "system", action: REFUSED_ACTION, resource: HOLD_RESOURCE };
  if (await tx.activityLog.count({ where: { ...row, createdAt: { gte: new Date(Date.now() - 86_400_000) } } }) >= DAILY_REFUSED_ROWS) return;
  await tx.activityLog.create({ data: { ...row, resourceId: `${session.kind}:${session.id}`, details: { reason, companyId: session.companyId ?? null,
    provider: call.provider, model: call.model } } });
}

/** Hold the worst case of one call. Throws SpendBlocked when it may not be sent; any failure here means not sent. */
export async function holdSessionCall(tenantId: string, session: CallSession, call: Call): Promise<SessionHold> {
  const callId = session.callId ?? `sc_${randomUUID()}`;
  let admitted: bigint | null | string;
  try {
    admitted = await inTenant(tenantId, async tx => {
      const answer = await admit(tx, tenantId, session, call, callId);
      if (typeof answer === "string") await traceRefusal(tx, tenantId, session, call, answer);
      return answer;
    });
  } catch (err) {
    logger.warn({ err, tenantId, sessionKind: session.kind }, "session call hold failed; not sent");
    throw new SpendBlocked("unavailable");
  }
  if (typeof admitted === "string") throw new SpendBlocked(admitted);
  return { tenantId, session, call, callId: admitted === null ? null : callId, maximum: admitted ?? 0n };
}

/** Never throws: the provider has answered and charged, so a failure here must not lose the answer. The sweep closes what stays open. */
async function closeOnce(hold: SessionHold, action: string, actual: bigint | null, used?: UsedTokens): Promise<void> {
  const { tenantId, callId } = hold;
  try {
    await inTenant(tenantId, async tx => {
      const at = await takeFence(tx, tenantId);
      const row = await tx.spendSessionHold.findUnique({ where: { tenantId_callId: { tenantId, callId: callId! } } });
      if (row?.state === "open") await closeHold(tx, row, at, "system", action, actual, used);
    });
  } catch (err) {
    logger.error({ err, tenantId, callId }, "session call hold could not be closed; the sweep closes it at its maximum");
  }
}

/** No price: the call is written down with its counts and no amount, never as zero. */
async function recordUnknown(hold: SessionHold, tokens: { inputTokens: number | null; outputTokens: number | null }): Promise<void> {
  const { tenantId, session, call } = hold;
  await inTenant(tenantId, tx => tx.activityLog.create({ data: { tenantId, actor: session.userId ?? "system", action: UNKNOWN_COST_ACTION,
    resource: HOLD_RESOURCE, resourceId: `${session.kind}:${session.id}`, details: { companyId: session.companyId ?? null,
      provider: call.provider, model: call.model, ...tokens } } }))
    .catch(err => logger.error({ err, tenantId, sessionKind: session.kind }, "session call of unknown cost could not be recorded"));
}

/** The provider answered. */
export async function settleSessionCall(hold: SessionHold, result: ChatCompletionResult): Promise<void> {
  const { call, maximum } = hold;
  // Neither a prompt nor an answer is empty: a zero means the provider reported nothing.
  const counted = !result.usageIncomplete && [result.inputTokens, result.outputTokens].every(n => Number.isSafeInteger(n) && n > 0);
  if (hold.callId === null) {
    return recordUnknown(hold, counted ? { inputTokens: result.inputTokens, outputTokens: result.outputTokens } : { inputTokens: null, outputTokens: null });
  }
  const answered = [result.model, result.reportedModel].filter((m): m is string => typeof m === "string" && m !== "");
  if (counted && !result.answeredUnlisted && answered.every(m => samePricedModel(call.model, m)) && !PARTIAL_USAGE.has(call.provider)) {
    const actual = settledMicros(call.model, result.inputTokens, result.outputTokens, result);
    if (actual !== null) return closeOnce(hold, HOLD_ACTION.settle, actual, result);
  }
  // Another model may cost more than the hold: when its price is known, the larger amount counts, and the row names that model.
  let amount = maximum, answeredModel: string | undefined;
  for (const m of counted ? answered : []) {
    const price = settledMicros(m, result.inputTokens, result.outputTokens, result) ?? 0n;
    if (price > amount) { amount = price; answeredModel = m; }
  }
  return closeOnce(hold, HOLD_ACTION.worstCase, amount, counted ? { ...result, answeredModel } : undefined);
}

/** The send failed. Only a proven no-charge gives the room back. */
export async function failSessionCall(hold: SessionHold, err: unknown, token: SingleSend): Promise<void> {
  if (noChargeFailure(err, token)) return hold.callId === null ? undefined : closeOnce(hold, HOLD_ACTION.cancel, null);
  if (hold.callId === null) return recordUnknown(hold, { inputTokens: null, outputTokens: null });
  return closeOnce(hold, HOLD_ACTION.worstCase, hold.maximum);
}
