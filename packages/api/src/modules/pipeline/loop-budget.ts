import { RISK_STOP_DESCRIPTIONS } from "@ai-company-os/core";
import { resolveSpendLimit, usdToMicros } from "../approval/paid-spend";
import { parseJobBudget } from "../run/job-budget";

/**
 * MAL-01 (founder spending policy 2026-12-20): the model-spend allowance of a
 * run is the customer's own task budget, the lower of Run.budgetUsd and the
 * job budget's maxUsd. When the customer set neither there is no
 * platform-imposed allowance (+Infinity): paid calls on platform keys are
 * refused outright elsewhere, and the customer's own key is theirs to meter.
 * An unreadable or malformed budget is 0 (refuse), never unlimited.
 * Paid-tool spend keeps its own rule (an unset run budget refuses paid tools).
 */
export function modelAllowanceMicros(runBudgetUsd: unknown, jobBudget: unknown): number {
  if (runBudgetUsd === null || runBudgetUsd === undefined) {
    const parsed = parseJobBudget(jobBudget);
    if (!parsed.ok) return 0;
    const maxUsd = parsed.budget?.maxUsd;
    if (maxUsd === undefined || maxUsd === null) return Infinity;
    return usdToMicros(maxUsd) ?? 0;
  }
  return resolveSpendLimit(runBudgetUsd, jobBudget).limitMicros ?? 0;
}

export interface GroupBudget {
  spentUsd: number;
  counted: ReadonlyMap<string, number>;
  activeSteps: number;
}

/**
 * BRA-358: split the remaining run/job allowance only among steps that need to run.
 * A resumed row is already in the pass total. Only a cost increase since that
 * snapshot comes out of this worker's share. Never round up a sibling's share.
 */
export function stepAllowanceMicros(
  run: { budgetUsd?: unknown; jobBudget?: unknown; costUsd?: unknown },
  group: GroupBudget | undefined,
  rowId: string,
  priorUsd: number,
): number {
  const limitMicros = modelAllowanceMicros(run.budgetUsd, run.jobBudget);
  const stored = usdToMicros(Number(run.costUsd ?? 0));
  const spent = usdToMicros(group?.spentUsd ?? 0);
  const counted = usdToMicros(group?.counted.get(rowId) ?? 0);
  const prior = usdToMicros(priorUsd);
  const size = group?.activeSteps ?? 1;
  if (!(limitMicros >= 0) || stored === null || spent === null || counted === null || prior === null ||
      !Number.isSafeInteger(size) || size < 1) return 0;
  if (limitMicros === Infinity) return Infinity;
  const share = Math.floor((limitMicros - Math.max(stored, spent)) / size);
  return Math.max(0, share - Math.max(0, prior - counted));
}

/** What a refused call says about the run's own limit (provider-reservation.ts); undefined when no limit is set. */
export function runLimitOf(run: { budgetUsd?: unknown; jobBudget?: unknown }, group: GroupBudget | undefined, stepUsd: number) {
  const micros = modelAllowanceMicros(run.budgetUsd, run.jobBudget);
  return micros > 0 && Number.isSafeInteger(micros) ? { micros, sharing: group?.activeSteps ?? 1, stepUsd } : undefined;
}

// BRA-232: a run spans agents, parallel steps, retries and resumptions. This
// opt-in gate does not replace per-loop, delegation, job or paid-spend guards.
export type LoopEvent = Readonly<{
  tenantId: string;
  runId: string;
  eventId: string;
  kind: "turn" | "agent_message";
  binding: string; // trusted fingerprint of actor, target, request and attempt
}>;

export type LoopUsage = Readonly<{ turns: number; agentMessages: number }>;
export type LoopSnapshot = Readonly<{
  authorized: boolean;
  limits: { maxTurns: number; maxAgentMessages: number } | null;
  usage: LoopUsage | null;
  prior: Pick<LoopEvent, "kind" | "binding"> | null;
}>;

export type LoopDecision = { version: "loop-budget.v1" } & (
  | { action: "allow"; usage: LoopUsage }
  | { action: "stop"; reason: "turns" | "agentMessages" | "duplicate" | "conflict" | "forbidden" | "unknown" | "limitsChanged" }
);

export interface LoopBudgetStore {
  // Lock (tenantId, runId), reload authority, limits, counts and the eventId
  // receipt in one transaction. On allow, persist usage and unique receipt
  // together. Return only after commit. No actual dispatch inside the callback.
  transact(event: LoopEvent, decide: (snapshot: LoopSnapshot) => LoopDecision): Promise<LoopDecision>;
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// One claim per model turn or directed agent message, never for user chat.
// Replay the same ID after uncertain commit. New work, including a new execution
// attempt, needs a fresh ID. No refund on error or reset on queue redelivery.
export async function claimLoopEvent(store: LoopBudgetStore, input: LoopEvent): Promise<LoopDecision> {
  const version = "loop-budget.v1";
  const unknown = { version, action: "stop", reason: "unknown" } as const;
  const event = Object.freeze({ ...input });
  if (
    ![event.tenantId, event.runId, event.eventId, event.binding].every((s) => typeof s === "string" && s.trim().length > 0) ||
    (event.kind !== "turn" && event.kind !== "agent_message")
  )
    return unknown;
  try {
    return await store.transact(event, ({ authorized, limits, usage, prior }) => {
      if (authorized !== true) return { version, action: "stop", reason: "forbidden" };
      if (prior !== null) {
        const same = prior.kind === event.kind && prior.binding === event.binding;
        return { version, action: "stop", reason: same ? "duplicate" : "conflict" };
      }
      if (!limits || !usage || ![limits.maxTurns, limits.maxAgentMessages, usage.turns, usage.agentMessages].every(validCount)) {
        return unknown;
      }
      const turn = event.kind === "turn";
      if (turn && usage.turns >= limits.maxTurns) return { version, action: "stop", reason: "turns" };
      if (!turn && usage.agentMessages >= limits.maxAgentMessages) return { version, action: "stop", reason: "agentMessages" };
      return {
        version,
        action: "allow",
        usage: { turns: usage.turns + (turn ? 1 : 0), agentMessages: usage.agentMessages + (turn ? 0 : 1) },
      };
    });
  } catch {
    return unknown;
  }
}

// GOZ-03: evaluate under the run lock BEFORE another tool dispatch. This is
// independent of failed-step detection. A success does not clear a repetition.
export type ToolLoopState = Readonly<{
  tenantId: string;
  runId: string;
  sequence: number; // last committed distinct tool completion, retained on resume
  tool: string | null;
  consecutive: number;
  paused: boolean;
}>;

type ToolCompletion = Readonly<{
  tenantId: string;
  runId: string;
  sequence: number; // durable ordinal assigned once per unique completed tool call
  tool: string; // canonical registry identity, never arguments or output
  outcome: "success" | "failure";
}>;

type ToolLoopPolicy = Readonly<{ enabledStops: readonly string[]; maxConsecutiveFailures: number }>;

// Persist next, pause and unique owner outbox entry together. The event key
// is a tuple, not a joined string. Only authorized resume may clear paused
// and reset tool/consecutive, without rewinding sequence or dropping receipts.
export function evaluateToolLoop(policy: ToolLoopPolicy, state: ToolLoopState, event: ToolCompletion) {
  const version = "tool-loop.v1";
  const blocked = { version, action: "block", reason: "unknown" } as const;
  const id = (s: unknown) => typeof s === "string" && s.length > 0 && s.trim() === s;
  if (
    !id(state?.tenantId) ||
    !id(state.runId) ||
    state.tenantId !== event?.tenantId ||
    state.runId !== event.runId ||
    !validCount(state.sequence) ||
    !validCount(state.consecutive) ||
    state.consecutive > state.sequence ||
    (state.consecutive === 0 ? state.tool !== null : !id(state.tool)) ||
    typeof state.paused !== "boolean"
  )
    return blocked;
  if (state.paused) return { version, action: "block", reason: "paused" } as const;
  if (
    !validCount(event.sequence) ||
    event.sequence === 0 ||
    !id(event.tool) ||
    (event.outcome !== "success" && event.outcome !== "failure")
  )
    return blocked;
  if (event.sequence <= state.sequence) return { version, action: "block", reason: "replay" } as const;
  if (event.sequence !== state.sequence + 1 || !Array.isArray(policy?.enabledStops)) return blocked;
  for (const stop of policy.enabledStops) {
    if (typeof stop !== "string" || !Object.hasOwn(RISK_STOP_DESCRIPTIONS, stop)) return blocked;
  }

  const enabled = policy.enabledStops.includes("loop_stop");
  const limit = policy.maxConsecutiveFailures;
  if (enabled && (!validCount(limit) || limit === 0)) return blocked;
  const consecutive = enabled ? (state.tool === event.tool ? state.consecutive + 1 : 1) : 0;
  const paused = enabled && consecutive >= limit;
  const next: ToolLoopState = { ...state, sequence: event.sequence, tool: enabled ? event.tool : null, consecutive, paused };
  if (!paused) return { version, action: "continue", next } as const;
  return {
    version,
    action: "pause",
    stopType: "loop_stop",
    reason: "repeated_tool",
    next,
    notice: {
      recipient: "owner",
      key: [state.tenantId, state.runId, "repeated_tool", event.sequence],
      details: { consecutiveCalls: consecutive },
    },
  } as const;
}
