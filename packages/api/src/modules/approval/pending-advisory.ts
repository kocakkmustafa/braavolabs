// BRA-503 ONY-07. The #587 advisory reviewer (braavo-core approvalReviewer)
// gets its snapshot only from server state, read in one tenant transaction:
// the pending exact-action card, the agent that asked (the persisted run step
// the card names), the effective restriction (EK2-03 ordered verdict for MCP
// cards, under the ONY-06 policy epoch), the paid-agent condition and the
// remaining run budget of the waiting run. Each bound gate that refuses
// (policy deny, run budget, call cap, agent paid calls off) turns the
// effective restriction into "deny", so the optional reviewer is never
// consulted for it. Other run-time checks (step allowance, plan and provider
// key, rate limits, task effect) are NOT bound here and still apply at replay;
// the result names them in `unchecked`, so "require-approval" never reads as
// "will run". The whole binding is read again
// after the review; any change, expiry or unreadable input discards the
// advice. Read-only: no grant, no decision, no spend, no dispatch token. The
// result carries authority "none" and must never reach /decide.
import type { Prisma } from "@prisma/client";
import { approvalReviewer } from "@braavo/core";
import { AppError } from "../../middleware/error";
import { orderedVerdictIn } from "./ordered-verdict";
import {
  evaluateBudgetAndCap, loadSpendBudget, remainingBudgetMicros, SPEND_ACTION, SPEND_READ_CAP, sumRecordedSpend, usdToMicros,
} from "./paid-spend";
import { currentPolicyRevision } from "./scoped-policy";

export const PENDING_ADVISORY_VERSION = "pending-advisory.v1";
type Tx = Prisma.TransactionClient;
type Snapshot = approvalReviewer.Snapshot;
type Restriction = Snapshot["facts"]["restriction"];

export type BudgetState = "within" | "over" | "call_cap" | "unknown" | "not_paid";
export type AgentState = "limit_unset" | "limit_set" | "paid_off";
export interface PendingBinding {
  snapshot: Snapshot;
  companyId: string;
  runStepId: string;
  authorizationRevision: string | null;
  /** Effective restriction before the gates below were applied (ordered verdict or the card itself). */
  policy: "deny" | "require-approval";
  agent: AgentState;
  budget: { state: BudgetState; limitMicros: string | null; remainingMicros: string | null; estimateMicros: string | null };
}

const unavailable = () => new AppError(404, "Approval advice unavailable");
const id = /^[A-Za-z0-9_:-]{1,200}$/;
const reviewed = new Set(["SPEND", "EXTERNAL_CONTROL", "HANDOFF", "SANDBOX_ESCAPE"]);
const risks = new Set(["low", "medium", "high"]);
const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The MCP ask scope the executor stamps on the card (tool-executor.ts, "mcp-ask.v1"). */
function askScope(raw: unknown) {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v) || v[0] !== "mcp-ask.v1") return null;
    const [, agentId, companyId, runStepId, installationId, authorizationRevision] = v;
    const fields = { agentId, companyId, runStepId, installationId, authorizationRevision };
    return Object.values(fields).every(x => typeof x === "string" && id.test(x)) ? fields as Record<keyof typeof fields, string> : null;
  } catch {
    return null;
  }
}

/** Pure: the paid-agent condition from the agent's stored monthly budget. 0 means paid calls OFF for the agent. */
export function agentCondition(monthlyBudgetUsd: unknown): AgentState | null {
  if (monthlyBudgetUsd === null || monthlyBudgetUsd === undefined) return "limit_unset";
  const micros = usdToMicros(Number(String(monthlyBudgetUsd)));
  if (micros === null) return null;
  return micros === 0 ? "paid_off" : "limit_set";
}

/** Pure: any bound gate that refuses narrows the restriction to deny. Never relaxes. A stored agent budget of 0
 * (paid calls off, founder spending policy) denies even though the executor does not read it yet: the safe side. */
export function effectiveRestriction(policy: "deny" | "require-approval", agent: AgentState, budget: BudgetState, paid: boolean): Restriction {
  if (policy === "deny") return "deny";
  if (paid && (agent === "paid_off" || budget !== "within")) return "deny";
  return "require-approval";
}

async function readBudget(tx: Tx, tenantId: string, run: { id: string; budgetUsd: unknown; jobBudget: unknown; costUsd: unknown }, amountUsd: unknown) {
  const estimate = amountUsd === null || amountUsd === undefined ? null : usdToMicros(Number(String(amountUsd)));
  const unknown = { state: "unknown" as const, limitMicros: null, remainingMicros: null, estimateMicros: estimate === null ? null : String(estimate) };
  if (estimate === null || estimate <= 0) return unknown;
  const { limitMicros, seedMicros } = await loadSpendBudget(tx as never, { tenantId, runId: run.id, run, priorCostUsd: 0 });
  if (limitMicros === null) return unknown;
  const rows = await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: run.id, action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust] } },
    select: { id: true, action: true, details: true },
    orderBy: { createdAt: "asc" },
    take: SPEND_READ_CAP,
  });
  if (rows.length >= SPEND_READ_CAP) return unknown;
  const recorded = sumRecordedSpend(rows, { tenantId, runId: run.id });
  if (recorded.micros === Number.MAX_SAFE_INTEGER) return unknown;
  const verdict = evaluateBudgetAndCap({
    estimateMicros: estimate, limitMicros, committedMicros: seedMicros, recordedMicros: recorded.micros, recordedCount: recorded.count,
  });
  const state: BudgetState = verdict.ok ? "within" : verdict.gate === "call_cap" ? "call_cap" : "over";
  return {
    state, limitMicros: String(limitMicros),
    remainingMicros: String(remainingBudgetMicros(limitMicros, seedMicros, recorded.micros)), estimateMicros: String(estimate),
  };
}

/**
 * The trusted binding for one pending card, or null when anything is missing,
 * stale, unreadable or not the caller's to see. Run inside one RepeatableRead
 * tenant transaction.
 */
export async function pendingBindingIn(tx: Tx, actor: { tenantId: string; userId: string }, approvalId: string): Promise<PendingBinding | null> {
  const { tenantId, userId } = actor;
  if (!id.test(tenantId) || !id.test(userId) || !id.test(approvalId)) return null;
  const card = await tx.approval.findFirst({
    where: {
      id: approvalId, tenantId, status: "PENDING", consumedAt: null,
      nonce: { not: null }, actionHash: { not: null }, expiresAt: { not: null },
      run: { status: "WAITING_APPROVAL", pipeline: { company: { tenantId, members: { some: { tenantId, userId } } } } },
    },
    select: {
      id: true, type: true, metadata: true, amountUsd: true, nonce: true, actionHash: true, expiresAt: true,
      run: { select: {
        id: true, budgetUsd: true, jobBudget: true, costUsd: true, ownerUserId: true,
        mcpActor: { select: { tenantId: true, userId: true } },
        pipeline: { select: { companyId: true } },
      } },
    },
  });
  if (!card?.nonce || !card.actionHash || !card.expiresAt || !reviewed.has(card.type)) return null;
  const meta = asObj(card.metadata);
  const toolName = meta.toolName;
  if (typeof toolName !== "string") return null;
  const companyId = card.run.pipeline.companyId;
  const ask = askScope(meta.mcpAskScope);
  const paidStep = typeof meta.paidAgentStep === "string" && id.test(meta.paidAgentStep) ? meta.paidAgentStep : null;
  // One trusted source for the acting agent. A paid card on the pinned path carries both (ENT-06 e): they must name the same step.
  if (!ask && (!paidStep || meta.mcpAskScope !== undefined)) return null;
  if (ask && meta.paidAgentStep !== undefined && paidStep !== ask.runStepId) return null;
  const runStepId = ask ? ask.runStepId : paidStep!;
  if (ask && ask.companyId !== companyId) return null;
  const step = await tx.runStep.findFirst({
    where: { id: runStepId, runId: card.run.id, run: { pipeline: { companyId, company: { tenantId } } } },
    select: { agentId: true },
  });
  if (!step?.agentId || (ask && step.agentId !== ask.agentId)) return null;
  const agent = await tx.agent.findFirst({
    where: { id: step.agentId, companyId, company: { tenantId } }, select: { id: true, monthlyBudgetUsd: true },
  });
  const agentState = agent && agentCondition(agent.monthlyBudgetUsd);
  if (!agent || !agentState) return null;

  let policy: "deny" | "require-approval" = "require-approval";
  let authorizationRevision: string | null = null;
  if (ask) {
    // The MCP account is the manual starter, as the executor pinned it.
    const accountId = card.run.mcpActor?.userId;
    if (!accountId || card.run.mcpActor?.tenantId !== tenantId || accountId !== card.run.ownerUserId) return null;
    const verdict = await orderedVerdictIn(tx, {
      tenantId, accountId, companyId, agentId: ask.agentId, installationId: ask.installationId, toolName,
    }).catch(() => null);
    // A rotated authority means the card was asked under a different grant: stale.
    if (!verdict || verdict.authorizationRevision !== ask.authorizationRevision) return null;
    policy = verdict.effect;
    authorizationRevision = verdict.authorizationRevision;
  }
  const epoch = await currentPolicyRevision(tx, tenantId);
  const policyRevision = epoch && /^[1-9][0-9]{0,15}$/.test(epoch) ? Number(epoch) : null;
  if (!policyRevision || !Number.isSafeInteger(policyRevision)) return null;

  const paid = !!paidStep;
  const budget = paid
    ? await readBudget(tx, tenantId, card.run, card.amountUsd)
    : { state: "not_paid" as const, limitMicros: null, remainingMicros: null, estimateMicros: null };
  const risk = typeof meta.riskLevel === "string" && risks.has(meta.riskLevel) ? meta.riskLevel : "high";
  const snapshot = {
    tenantId, agentId: agent.id, runId: card.run.id, approvalId: card.id, status: "PENDING" as const,
    nonce: card.nonce, actionHash: card.actionHash, expiresAtMs: card.expiresAt.getTime(), policyRevision,
    facts: {
      type: card.type as Snapshot["facts"]["type"],
      risk: risk as Snapshot["facts"]["risk"],
      transfer: (ask || card.type === "EXTERNAL_CONTROL" ? "external" : "unknown") as Snapshot["facts"]["transfer"],
      restriction: effectiveRestriction(policy, agentState, budget.state, paid),
    },
  };
  return { snapshot, companyId, runStepId, authorizationRevision, policy, agent: agentState, budget };
}

/** Run-time checks the replay still applies that this binding does not read. */
export const UNCHECKED_AT_REPLAY = Object.freeze(["step_allowance", "plan_and_provider_key", "rate_limit", "task_effect"] as const);

// Revisions stay server-side (scoped-policy.ts: never in general approval responses); they are compared, not returned.
export interface PendingAdvice {
  version: typeof PENDING_ADVISORY_VERSION;
  authority: "none";
  unchecked: typeof UNCHECKED_AT_REPLAY;
  approvalId: string;
  advisory: approvalReviewer.Advisory;
  restriction: Restriction;
  agent: AgentState;
  budget: PendingBinding["budget"];
}

type Read = () => Promise<PendingBinding | null>;

/** Pure orchestration over a binding reader: review, then read again and discard on any change. */
export async function adviseOver(read: Read, reviewer?: approvalReviewer.Reviewer): Promise<PendingAdvice | null> {
  const first = await read().catch(() => null);
  if (!first) return null;
  // The reviewer gets only the facts and only when no gate already refuses.
  const consult = first.snapshot.facts.restriction === "deny" ? undefined : reviewer;
  // review() reads synchronously; the full binding is read again below, outside the reviewer's time window.
  const advisory = await approvalReviewer.review(() => first.snapshot, consult);
  if (!advisory) return null;
  const last = await read().catch(() => null);
  if (!last || JSON.stringify(last) !== JSON.stringify(first) || Date.now() >= first.snapshot.expiresAtMs) return null;
  return {
    version: PENDING_ADVISORY_VERSION, authority: "none", unchecked: UNCHECKED_AT_REPLAY, approvalId: first.snapshot.approvalId,
    advisory, restriction: first.snapshot.facts.restriction, agent: first.agent, budget: first.budget,
  };
}

/** Flag PENDING_ADVISORY_READ (default OFF). Caller runs inside the actor's tenant context. Unmounted. */
export async function readPendingAdvice(
  actor: { tenantId: string; userId: string }, approvalId: unknown, reviewer?: approvalReviewer.Reviewer,
): Promise<PendingAdvice> {
  if (process.env.PENDING_ADVISORY_READ !== "true" || typeof approvalId !== "string") throw unavailable();
  const { tenantTx } = await import("../../lib/db");
  let conflict = false;
  const read: Read = () => tenantTx(tx => pendingBindingIn(tx, actor, approvalId), { isolationLevel: "RepeatableRead" })
    .catch(error => {
      // A concurrent policy change (same mapping as readOrderedVerdict): read again, never reuse.
      if (error?.code === "P2034" ||
          (error?.code === "P2010" && (error.meta?.code === "40001" || error.meta?.code === "40P01"))) conflict = true;
      throw error;
    });
  const advice = await adviseOver(read, reviewer);
  if (!advice && conflict) throw new AppError(409, "Refresh approval advice");
  if (!advice) throw unavailable();
  return advice;
}
