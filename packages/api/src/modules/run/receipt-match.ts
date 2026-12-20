import type { Prisma } from "@prisma/client";

// GOZ-04 (BRA-394): match the #731 settled receipts against the cost the run
// recorded on its steps (the per-agent cost other views sum), step by step.
// Totals alone can hide a settled amount missing on one step behind an equal
// cost outside receipts on another (MAL-03 gap 3). Read in the caller's
// repeatable-read transaction together with the receipts. Settled-only.
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const STEP_READ_CAP = 1000;
// The hierarchical runner records its manager's own calls on the run only
// (manager-close.ts), never on the manager's dispatch row.
const MANAGER_STEP = "manager:dispatch";

type Tx = Prisma.TransactionClient;
export type Charge = { callId: string; stepId: string; agentId: string; state: string; actual: bigint | null };
export type Step = { id: string; agentId: string | null; name: string; stepIndex: number; costUsd: unknown };
export type AgentMatch = {
  agentId: string;
  settledMicroUsd: string;
  recordedMicroUsd: string | null;
  outsideMicroUsd: string | null;
  shortMicroUsd: string | null;
  matched: boolean;
};
export type RunMatch = {
  version: "run-receipt-match.v1";
  status: "pending" | "matched" | "differs" | "conflict";
  settledMicroUsd: string;
  runRecordedMicroUsd: string | null;
  unassignedMicroUsd: string | null;
  agents: AgentMatch[];
};

export const toMicros = (value: unknown): bigint | null => {
  if (value === null || value === undefined) return 0n;
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(value));
  return match ? BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0")) : null;
};

/** Pure part. Null when a recorded cost is unreadable. */
export function matchReceipts(
  charges: readonly Charge[],
  steps: readonly Step[],
  run: { costUsd: unknown; finished: boolean },
): RunMatch | null {
  const version = "run-receipt-match.v1";
  const byStep = new Map(steps.map((step) => [step.id, step]));
  const settledByStep = new Map<string, bigint>();
  const agents = new Map<string, { settled: bigint; recorded: bigint; outside: bigint; short: bigint }>();
  const agent = (id: string) => {
    const found = agents.get(id) ?? { settled: 0n, recorded: 0n, outside: 0n, short: 0n };
    agents.set(id, found);
    return found;
  };
  let settled = 0n;
  let open = false;
  let conflict = false;
  for (const charge of charges) {
    if (charge.state === "open") open = true;
    if (charge.state !== "settled" || charge.actual === null) continue;
    settled += charge.actual;
    agent(charge.agentId).settled += charge.actual;
    // The hold was admitted against this step and its agent. A step that is
    // gone or now names another agent leaves the receipt unattributable.
    const step = byStep.get(charge.stepId);
    if (!step || step.agentId !== charge.agentId) conflict = true;
    settledByStep.set(charge.stepId, (settledByStep.get(charge.stepId) ?? 0n) + charge.actual);
  }
  const settledOnly = (status: RunMatch["status"]): RunMatch => ({
    version,
    status,
    settledMicroUsd: settled.toString(),
    runRecordedMicroUsd: null,
    unassignedMicroUsd: null,
    agents: Array.from(agents)
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
      .map(([agentId, a]) => ({
        agentId,
        settledMicroUsd: a.settled.toString(),
        recordedMicroUsd: null,
        outsideMicroUsd: null,
        shortMicroUsd: null,
        matched: false,
      })),
  });
  if (conflict) return settledOnly("conflict");
  // An open hold may sit in the recorded cost as an estimate, and a live run
  // can still record cost: compare only a finished run with every hold closed.
  if (open || !run.finished) return settledOnly("pending");
  const runRecorded = toMicros(run.costUsd);
  if (runRecorded === null) return null;
  let stepsRecorded = 0n;
  const recorded = new Map<string, bigint>();
  for (const step of steps) {
    const cost = toMicros(step.costUsd);
    if (cost === null) return null;
    stepsRecorded += cost;
    recorded.set(step.id, cost);
  }
  // Cost on the run but on no step. Only the single manager row of a
  // hierarchical run may own it; anything else stays unassigned.
  let remainder = runRecorded - stepsRecorded;
  const managers = steps.filter((step) => step.name === MANAGER_STEP && step.stepIndex === 0 && step.agentId !== null);
  if (remainder > 0n && managers.length === 1) {
    recorded.set(managers[0].id, (recorded.get(managers[0].id) ?? 0n) + remainder);
    remainder = 0n;
  }
  for (const step of steps) {
    const cost = recorded.get(step.id) ?? 0n;
    const paid = settledByStep.get(step.id) ?? 0n;
    if (step.agentId === null) {
      // Receipts always name an agent (conflict above); this is recorded cost only.
      remainder += cost;
      continue;
    }
    if (cost === 0n && paid === 0n && !agents.has(step.agentId)) continue;
    const a = agent(step.agentId);
    a.recorded += cost;
    if (cost > paid) a.outside += cost - paid;
    else a.short += paid - cost;
  }
  // Stable order for clients and snapshots: by agent id, not by call order.
  const list = Array.from(agents)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([agentId, a]) => ({
      agentId,
      settledMicroUsd: a.settled.toString(),
      recordedMicroUsd: a.recorded.toString(),
      outsideMicroUsd: a.outside.toString(),
      shortMicroUsd: a.short.toString(),
      matched: a.outside === 0n && a.short === 0n,
    }));
  // A negative remainder means the steps record more than the run: the
  // records disagree with each other, so nothing is matched.
  const matched = remainder === 0n && list.every((a) => a.matched);
  return {
    version,
    status: matched ? "matched" : "differs",
    settledMicroUsd: settled.toString(),
    runRecordedMicroUsd: runRecorded.toString(),
    unassignedMicroUsd: remainder.toString(),
    agents: list,
  };
}

/** Match of one run, read inside the caller's transaction. Null when unreadable or over the read cap. */
export async function readRunMatch(tx: Tx, tenantId: string, runId: string, charges: readonly Charge[]): Promise<RunMatch | null> {
  const scope = { runId, run: { pipeline: { company: { tenantId } } } };
  const run = await tx.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } },
    select: { costUsd: true, status: true },
  });
  if (!run) return null;
  const steps = await tx.runStep.findMany({
    where: scope,
    select: { id: true, agentId: true, name: true, stepIndex: true, costUsd: true, status: true },
    orderBy: { id: "asc" },
    take: STEP_READ_CAP + 1,
  });
  if (steps.length > STEP_READ_CAP) return null;
  // A stopped run can leave a step RUNNING whose in-flight turn records cost later.
  const finished = TERMINAL.has(run.status) && !steps.some((step) => step.status === "RUNNING");
  return matchReceipts(charges, steps, { costUsd: run.costUsd, finished });
}
