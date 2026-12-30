// BRA-503 ONY-07. The #587 advisory reviewer (braavo-core approvalReviewer)
// gets its snapshot only from server state, read in one tenant transaction:
// the pending exact-action card, the agent that asked (the persisted run step
// the card names), the effective restriction (EK2-03 ordered verdict for MCP
// cards, under the ONY-06 policy epoch), the paid-agent condition, the
// remaining run budget of the waiting run and its step's share of it, the
// agent's month, the monthly limits, the task effect, and (after the
// transaction) plan, provider key and per-minute limits: the checks the replay
// applies, read by the same code. Each one that refuses or cannot be read turns
// the effective restriction into "deny" and is named in `refusedBy`, so the
// optional reviewer is never consulted for it. What is not read is named in
// `unchecked`, so "require-approval" never reads as "will run": the replay
// checks everything again. The whole binding is read again after the review; any change, expiry or unreadable input discards the
// advice. Read-only: no grant, no decision, no spend, no dispatch token. The
// result carries authority "none" and must never reach /decide.
import type { Prisma } from "@prisma/client";
import { approvalReviewer } from "@braavo/core";
import { AppError } from "../../middleware/error";
import { orderedVerdictIn } from "./ordered-verdict";
import { runEffectKey, stepEffectKey } from "../../lib/task-effects";
import { stepAllowanceMicros } from "../pipeline/loop-budget";
import { agentMonthIn, checkMonth, monthCheckEnabled } from "../spend-cap/run-budget";
import { isExactActionApprovalEnabled } from "./exact-action";
import {
  evaluateBudgetAndCap, loadSpendBudget, PAID_CALLS_PER_MINUTE, paidMinutePreGate, remainingBudgetMicros, resolvePaidMinuteLimit,
  SPEND_ACTION, SPEND_READ_CAP, sumRecordedSpend, usdToMicros,
} from "./paid-spend";
import { currentPolicyRevision } from "./scoped-policy";
import { cappedConnectorCallsEnabled } from "../marketplace/connector-spend";
import { connectorRoom } from "../../lib/connector-ceiling";

export const PENDING_ADVISORY_VERSION = "pending-advisory.v1";
type Tx = Prisma.TransactionClient;
type Snapshot = approvalReviewer.Snapshot;
type Restriction = Snapshot["facts"]["restriction"];
/** The last moment a date can hold. */
const NO_END_MS = 8_640_000_000_000_000;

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
  /** The agent's calendar month (UTC); null for a card that costs nothing. */
  agentMonth: { state: "within" | "over" | "no_limit" | "unknown"; limitMicros: string | null; usedMicros: string | null } | null;
  /** Every check that would refuse the call now, in the order of REFUSALS. */
  refusedBy: Refusal[];
  toolName: string;
  paid: boolean;
}

export const REFUSALS = Object.freeze([
  "policy", "paid_calls_off", "agent_paid_off", "run_budget", "call_cap", "step_allowance", "agent_month", "monthly_limit",
  "task_effect", "plan", "provider_key", "rate_limit",
] as const);
export type Refusal = (typeof REFUSALS)[number];

/** Pure: any refusal narrows to deny. Never relaxes. */
export function withRefusals(b: PendingBinding, more: readonly Refusal[]): PendingBinding {
  const all = new Set([...b.refusedBy, ...more]);
  const refusedBy = REFUSALS.filter(r => all.has(r));
  const restriction: Restriction = refusedBy.length > 0 ? "deny" : b.snapshot.facts.restriction;
  return { ...b, refusedBy, snapshot: { ...b.snapshot, facts: { ...b.snapshot.facts, restriction } } };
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

type RunMoney = { id: string; budgetUsd: unknown; jobBudget: unknown; costUsd: unknown };

/**
 * The share of the run's allowance this step gets when it resumes (runner.ts: the steps with the same order that still have to run
 * share what is left), in micro-USD. 0 = refused or unreadable, Infinity = the run has no allowance to share.
 */
async function readStepShare(tx: Tx, tenantId: string, run: RunMoney, steps: unknown, step: { id: string; stepIndex: number; costUsd: unknown }): Promise<number> {
  if (!Array.isArray(steps) || !steps.every(s => s && typeof s === "object")) return 0;
  const orders = (steps as { order?: number | null }[]).map((s, i) => s.order ?? i).sort((a, b) => a - b);
  const own = orders[step.stepIndex];
  if (own === undefined || !orders.every(Number.isFinite)) return 0;
  const group = orders.flatMap((order, i) => (order === own ? [i] : []));
  const scope = { runId: run.id, run: { pipeline: { company: { tenantId } } } };
  const done = await tx.runStep.findMany({
    where: { ...scope, status: "COMPLETED", stepIndex: { in: group } }, select: { stepIndex: true }, distinct: ["stepIndex"],
  });
  const finished = new Set(done.map(d => d.stepIndex));
  const { _sum } = await tx.runStep.aggregate({ where: scope, _sum: { costUsd: true } });
  const cost = Number(String(step.costUsd ?? 0));
  return stepAllowanceMicros(run, {
    spentUsd: Math.max(Number(String(run.costUsd ?? 0)), Number(String(_sum.costUsd ?? 0))),
    counted: new Map([[step.id, cost]]),
    activeSteps: group.filter(i => i === step.stepIndex || !finished.has(i)).length,
  }, step.id, cost);
}

/** Has this action been requested in this run already (RUN_TASK_EFFECTS)? Then the replay does not send it again. */
async function effectTaken(tx: Tx, a: { tenantId: string; runId: string; paid: boolean; stepIndex: number; toolName: string; input: unknown }): Promise<boolean> {
  if (process.env.RUN_TASK_EFFECTS !== "true") return false;
  let effectKey: string;
  try {
    effectKey = a.paid ? runEffectKey(a.toolName, a.input) : stepEffectKey(a.stepIndex, a.toolName, a.input);
  } catch {
    return true; // an input that cannot be bound never runs
  }
  return !!(await tx.taskEffect.findFirst({ where: { tenantId: a.tenantId, runId: a.runId, effectKey }, select: { runId: true } }));
}

async function readBudget(tx: Tx, tenantId: string, run: RunMoney, amountUsd: unknown) {
  const estimate = amountUsd === null || amountUsd === undefined ? null : usdToMicros(Number(String(amountUsd)));
  const unknown = { state: "unknown" as const, limitMicros: null, remainingMicros: null, estimateMicros: estimate === null ? null : String(estimate), seedMicros: 0 };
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
    remainingMicros: String(remainingBudgetMicros(limitMicros, seedMicros, recorded.micros)), estimateMicros: String(estimate), seedMicros,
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
      nonce: { not: null }, actionHash: { not: null }, OR: [{ expiresAt: { not: null } }, { openEnded: true }],
      run: { status: "WAITING_APPROVAL", pipeline: { company: { tenantId, members: { some: { tenantId, userId } } } } },
    },
    select: {
      id: true, type: true, metadata: true, amountUsd: true, nonce: true, actionHash: true, expiresAt: true, openEnded: true,
      run: { select: {
        id: true, budgetUsd: true, jobBudget: true, costUsd: true, ownerUserId: true,
        mcpActor: { select: { tenantId: true, userId: true } },
        pipeline: { select: { id: true, companyId: true, steps: true } },
      } },
    },
  });
  if (!card?.nonce || !card.actionHash || !reviewed.has(card.type)) return null;
  // A card that waits for a person (APPROVALS_WAIT) has no end: the advice over it is still read twice and compared.
  const expiresAtMs = card.openEnded ? NO_END_MS : card.expiresAt?.getTime();
  if (expiresAtMs === undefined) return null;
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
    select: { id: true, agentId: true, stepIndex: true, costUsd: true },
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
  const { seedMicros, ...budget } = paid
    ? await readBudget(tx, tenantId, card.run, card.amountUsd)
    : { state: "not_paid" as const, limitMicros: null, remainingMicros: null, estimateMicros: null, seedMicros: 0 };
  const refusedBy: Refusal[] = [];
  // A connector's card can only be spent as a single-use grant: with exact approval off the executor refuses the call.
  if (policy === "deny" || (ask && !isExactActionApprovalEnabled())) refusedBy.push("policy");
  // Under the spend cap only a priced connector may be paid (connector-spend.ts, `paidCallClosedByCap`).
  const underCap = paid && toolName.startsWith("mcp_") && cappedConnectorCallsEnabled();
  if (paid && ((process.env.PROVIDER_SPEND_CAP === "true" && !underCap) || !isExactActionApprovalEnabled())) refusedBy.push("paid_calls_off");
  if (paid && agentState === "paid_off") refusedBy.push("agent_paid_off");
  if (budget.state === "call_cap") refusedBy.push("call_cap");
  if (budget.state === "over" || budget.state === "unknown") refusedBy.push("run_budget");
  const need = Number(budget.estimateMicros ?? 0);
  const share = await readStepShare(tx, tenantId, card.run, card.run.pipeline.steps, step);
  if (share <= 0 || need > share) refusedBy.push("step_allowance");
  let agentMonth: PendingBinding["agentMonth"] = null;
  if (paid) {
    const { limit, used } = await agentMonthIn(tx, { tenantId, companyId, projectId: card.run.pipeline.id, agentId: agent.id });
    const state = limit === false || (limit !== null && used === null) ? "unknown"
      : limit === null ? "no_limit" : used! + BigInt(need) > limit ? "over" : "within";
    agentMonth = {
      state, limitMicros: typeof limit === "bigint" ? String(limit) : null, usedMicros: used === null ? null : String(used),
    };
    if (state === "unknown" || state === "over") refusedBy.push("agent_month");
  }
  if (underCap && !(await connectorRoom(tx, { tenantId, companyId, runId: card.run.id, runStepId }, need, { reserve: false, waiting: true })).ok) refusedBy.push("monthly_limit");
  if (monthCheckEnabled() && !(await checkMonth(tx, {
    tenantId, runId: card.run.id, needMicros: need, committedMicros: Math.ceil(seedMicros), reserve: false,
  })).ok) refusedBy.push("monthly_limit");
  if (await effectTaken(tx, { tenantId, runId: card.run.id, paid, stepIndex: step.stepIndex, toolName, input: meta.input })) refusedBy.push("task_effect");
  const risk = typeof meta.riskLevel === "string" && risks.has(meta.riskLevel) ? meta.riskLevel : "high";
  const snapshot = {
    tenantId, agentId: agent.id, runId: card.run.id, approvalId: card.id, status: "PENDING" as const,
    nonce: card.nonce, actionHash: card.actionHash, expiresAtMs, policyRevision,
    facts: {
      type: card.type as Snapshot["facts"]["type"],
      risk: risk as Snapshot["facts"]["risk"],
      transfer: (ask || card.type === "EXTERNAL_CONTROL" ? "external" : "unknown") as Snapshot["facts"]["transfer"],
      restriction: effectiveRestriction(policy, agentState, budget.state, paid),
    },
  };
  return withRefusals({
    snapshot, companyId, runStepId, authorizationRevision, policy, agent: agentState, budget, agentMonth, refusedBy, toolName, paid,
  }, []);
}

/**
 * The checks the executor makes outside a transaction, by its own functions: plan, sandbox purchase and provider key, and the
 * per-minute limits. They open their own tenant transactions, so they run after the binding's. Unreadable = refused.
 */
export async function runtimeRefusals(b: PendingBinding): Promise<Refusal[]> {
  const { tenantId } = b.snapshot;
  const { toolName, companyId } = b;
  const connector = toolName.startsWith("mcp_");
  const { getToolMeta } = await import("../agent/registry");
  const meta = connector ? undefined : getToolMeta(toolName);
  const out: Refusal[] = [];
  if (b.paid) {
    if (!connector && typeof meta?.estimateCostUsd !== "function") return ["paid_calls_off"]; // no such paid tool any more
    if (connector || meta?.paidExternalCall) {
      const { checkPaidRuntimeGates } = await import("../agent/paid-runtime-gates");
      const gate = await checkPaidRuntimeGates(toolName, { tenantId, companyId }, { ownCredential: connector });
      if (!gate.ok) out.push(gate.gate === "key" ? "provider_key" : "plan");
    }
    const { prisma, tenantTx } = await import("../../lib/db");
    const minuteLimit = resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, toolName);
    if (await paidMinutePreGate({ db: prisma as never, tx: tenantTx as never }, { tenantId, toolName, minuteLimit })) out.push("rate_limit");
  }
  const { toolRateLimitError } = await import("../agent/tool-executor");
  if (await toolRateLimitError(toolName, meta?.rateLimit, companyId).catch(() => "unreadable")) out.push("rate_limit");
  return out;
}

/** Checks of the replay that this read does not make. A connector's own limits (price, install cap, key) are checked when it is called. */
export const UNCHECKED_AT_REPLAY = Object.freeze(["agent_tool_list", "run_stops"] as const);
export const UNCHECKED_CONNECTOR = Object.freeze([...UNCHECKED_AT_REPLAY, "connector_limits"] as const);

// Revisions stay server-side (scoped-policy.ts: never in general approval responses); they are compared, not returned.
export interface PendingAdvice {
  version: typeof PENDING_ADVISORY_VERSION;
  authority: "none";
  /** Empty = nothing that was read refuses the call now. Information, not a promise. */
  refusedBy: readonly Refusal[];
  unchecked: typeof UNCHECKED_AT_REPLAY | typeof UNCHECKED_CONNECTOR;
  approvalId: string;
  advisory: approvalReviewer.Advisory;
  restriction: Restriction;
  agent: AgentState;
  budget: PendingBinding["budget"];
  agentMonth: PendingBinding["agentMonth"];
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
    version: PENDING_ADVISORY_VERSION, authority: "none", approvalId: first.snapshot.approvalId,
    unchecked: first.toolName.startsWith("mcp_") ? UNCHECKED_CONNECTOR : UNCHECKED_AT_REPLAY,
    advisory, restriction: first.snapshot.facts.restriction, refusedBy: first.refusedBy,
    agent: first.agent, budget: first.budget, agentMonth: first.agentMonth,
  };
}

/** Flag PENDING_ADVISORY_READ (default OFF). Caller runs inside the actor's tenant context.
 * Read by GET /approvals/:id/advice (router.ts), which passes no reviewer: the route spends nothing. */
export async function readPendingAdvice(
  actor: { tenantId: string; userId: string }, approvalId: unknown, reviewer?: approvalReviewer.Reviewer,
): Promise<PendingAdvice> {
  if (process.env.PENDING_ADVISORY_READ !== "true" || typeof approvalId !== "string") throw unavailable();
  const { tenantTx } = await import("../../lib/db");
  let conflict = false;
  const read: Read = () => tenantTx(tx => pendingBindingIn(tx, actor, approvalId), { isolationLevel: "RepeatableRead", timeout: 15_000 })
    .then(async b => b && withRefusals(b, await runtimeRefusals(b)))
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
