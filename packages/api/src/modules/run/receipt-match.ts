import type { Prisma } from "@prisma/client";
import { isManagerDispatchRow } from "../pipeline/reserved-step-names";

// GOZ-04 (BRA-394): match the #731 settled receipts against the cost the run
// recorded on its steps (the per-agent cost other views sum), step by step.
// Totals alone can hide a settled amount missing on one step behind an equal
// cost outside receipts on another (MAL-03 gap 3). Read in the caller's
// repeatable-read transaction together with the receipts. Settled-only.
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const STEP_READ_CAP = 1000;

type Tx = Prisma.TransactionClient;
export type Charge = { callId: string; stepId: string; agentId: string; state: string; actual: bigint | null };
export type Step = { id: string; agentId: string | null; name: string; stepIndex: number; costUsd: unknown };
export type Pipeline = { pipelineType: string; managerAgentId: string | null };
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
  stepsOverRunMicroUsd: string | null;
  agents: AgentMatch[];
};

export const toMicros = (value: unknown): bigint | null => {
  if (value === null || value === undefined) return 0n;
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(value));
  return match ? BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0")) : null;
};

const byAgentId = <T>(entries: Iterable<[string, T]>) => Array.from(entries).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));

export type Unit = { manager: boolean; agentId: string | null; stepIds: string[]; cost: bigint; paid: bigint };

/** What is compared: each step on its own, the manager as one unit. Null when a recorded cost is unreadable. */
export function compareUnits(steps: readonly Step[], settledByStep: ReadonlyMap<string, bigint>, run: { costUsd: unknown; pipeline: Pipeline }) {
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
  // Two separate gaps, never netted against each other: cost on the run but
  // on no step, and steps recording more than the run.
  const runGap = runRecorded - stepsRecorded;
  let unassigned = runGap > 0n ? runGap : 0n;
  const stepsOverRun = runGap < 0n ? -runGap : 0n;
  // The hierarchical runner records its manager's own calls on the run only
  // (manager-close.ts), never on the dispatch row; a retry opens a new
  // dispatch row for the same manager. All of them form one unit, recognised
  // structurally (never by name alone) and owning the run-only cost.
  const managerRows = steps.filter((step) => isManagerDispatchRow(step, run.pipeline));
  const units: Unit[] = [];
  if (managerRows.length) {
    const sum = (map: ReadonlyMap<string, bigint>) => managerRows.reduce((total, step) => total + (map.get(step.id) ?? 0n), 0n);
    units.push({ manager: true, agentId: managerRows[0].agentId, stepIds: managerRows.map((step) => step.id),
      cost: sum(recorded) + unassigned, paid: sum(settledByStep) });
    unassigned = 0n;
  }
  const managerIds = new Set(managerRows.map((step) => step.id));
  for (const step of steps) {
    if (managerIds.has(step.id)) continue;
    units.push({ manager: false, agentId: step.agentId, stepIds: [step.id],
      cost: recorded.get(step.id) ?? 0n, paid: settledByStep.get(step.id) ?? 0n });
  }
  return { runRecorded, unassigned, stepsOverRun, units };
}

/** Pure part. Null when a recorded cost is unreadable. */
export function matchReceipts(
  charges: readonly Charge[],
  steps: readonly Step[],
  run: { costUsd: unknown; finished: boolean; pipeline: Pipeline },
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
    stepsOverRunMicroUsd: null,
    agents: byAgentId(agents).map(([agentId, a]) => ({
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
  const compared = compareUnits(steps, settledByStep, run);
  if (!compared) return null;
  const { runRecorded, stepsOverRun, units } = compared;
  let unassigned = compared.unassigned;
  for (const unit of units) {
    if (unit.agentId === null) {
      // Receipts always name an agent (conflict above); this is recorded cost only.
      unassigned += unit.cost;
      continue;
    }
    if (unit.cost === 0n && unit.paid === 0n && !agents.has(unit.agentId)) continue;
    const a = agent(unit.agentId);
    a.recorded += unit.cost;
    if (unit.cost > unit.paid) a.outside += unit.cost - unit.paid;
    else a.short += unit.paid - unit.cost;
  }
  // Stable order for clients and snapshots: by agent id, not by call order.
  const list = byAgentId(agents).map(([agentId, a]) => ({
    agentId,
    settledMicroUsd: a.settled.toString(),
    recordedMicroUsd: a.recorded.toString(),
    outsideMicroUsd: a.outside.toString(),
    shortMicroUsd: a.short.toString(),
    matched: a.outside === 0n && a.short === 0n,
  }));
  const matched = unassigned === 0n && stepsOverRun === 0n && list.every((a) => a.matched);
  return {
    version,
    status: matched ? "matched" : "differs",
    settledMicroUsd: settled.toString(),
    runRecordedMicroUsd: runRecorded.toString(),
    unassignedMicroUsd: unassigned.toString(),
    stepsOverRunMicroUsd: stepsOverRun.toString(),
    agents: list,
  };
}

/** Run and steps to match, read inside the caller's transaction. Null when unreadable or over the read cap. */
export async function readMatchInput(tx: Tx, tenantId: string, runId: string) {
  const run = await tx.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } },
    select: { costUsd: true, status: true, pipeline: { select: { pipelineType: true, managerAgentId: true } } },
  });
  if (!run) return null;
  const steps = await tx.runStep.findMany({
    where: { runId, run: { pipeline: { company: { tenantId } } } },
    select: { id: true, agentId: true, name: true, stepIndex: true, costUsd: true, status: true },
    orderBy: { id: "asc" },
    take: STEP_READ_CAP + 1,
  });
  if (steps.length > STEP_READ_CAP) return null;
  // A stopped run can leave a step RUNNING whose in-flight turn records cost later.
  const finished = TERMINAL.has(run.status) && !steps.some((step) => step.status === "RUNNING");
  return { steps, run: { costUsd: run.costUsd, finished, pipeline: run.pipeline } };
}

/** Match of one run, read inside the caller's transaction. Null when unreadable or over the read cap. */
export async function readRunMatch(tx: Tx, tenantId: string, runId: string, charges: readonly Charge[]): Promise<RunMatch | null> {
  const input = await readMatchInput(tx, tenantId, runId);
  return input && matchReceipts(charges, input.steps, input.run);
}
