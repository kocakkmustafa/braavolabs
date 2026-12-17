import { resolveSpendLimit, usdToMicros } from "../approval/paid-spend";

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
  const { limitMicros } = resolveSpendLimit(run.budgetUsd ?? 1, run.jobBudget);
  const stored = usdToMicros(Number(run.costUsd ?? 0));
  const spent = usdToMicros(group?.spentUsd ?? 0);
  const counted = usdToMicros(group?.counted.get(rowId) ?? 0);
  const prior = usdToMicros(priorUsd);
  const size = group?.activeSteps ?? 1;
  if (limitMicros === null || stored === null || spent === null || counted === null || prior === null ||
      !Number.isSafeInteger(size) || size < 1) return 0;
  const share = Math.floor((limitMicros - Math.max(stored, spent)) / size);
  return Math.max(0, share - Math.max(0, prior - counted));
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
  | { action: "stop"; reason: "turns" | "agentMessages" | "duplicate" | "conflict" | "forbidden" | "unknown" }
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
