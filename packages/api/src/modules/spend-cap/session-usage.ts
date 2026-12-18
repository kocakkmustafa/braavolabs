import { jobCostByAgent } from "./report";
import { money } from "./reservation";

type Scope = { tenantId: string; sessionId: string };
type Job = Scope & { runId: string; cost: bigint | null };
type Step = Job & { stepId: string; promptTokens: number | null; completionTokens: number | null };
type Charge = Scope & Parameters<typeof jobCostByAgent>[2][number] & { stepId: string; state: "settled" };

export type UsageSnapshot = Scope & {
  revision: number;
  complete: boolean;
  jobs: readonly Job[];
  steps: readonly Step[];
  charges: readonly Charge[];
};

const id = (s: string) => typeof s === "string" && s.length > 0 && s.trim() === s;
const count = (n: number | null): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

// One authorized repeatable-read snapshot. Include failed and interrupted work.
// Caller attests complete session membership and coverage of every billed call.
// Costs are integer micro USD. Never add job, step and call costs together.
// Replace prior snapshots by increasing revision, never accumulate SSE deltas.
export function reconcileSession(snapshot: UsageSnapshot) {
  const version = "session-usage.v1";
  const unknown = { version, status: "unknown" } as const;
  const mismatch = { version, status: "mismatch" } as const;
  const { tenantId, sessionId, revision } = snapshot;
  if (!id(tenantId) || !id(sessionId) || !count(revision) || snapshot.complete !== true) return unknown;
  const scoped = (row: Scope) => row.tenantId === tenantId && row.sessionId === sessionId;
  const jobs = new Map<string, { cost: bigint; charges: Charge[] }>();
  for (const job of snapshot.jobs) {
    if (!scoped(job) || !id(job.runId) || !money(job.cost)) return unknown;
    const prior = jobs.get(job.runId);
    if (prior && prior.cost !== job.cost) return unknown;
    if (!prior) jobs.set(job.runId, { cost: job.cost, charges: [] });
  }
  // RunStep usage is cumulative for that row, including retried turns.
  const steps = new Map<string, { row: Step; posted: bigint }>();
  let prompt = 0n,
    completion = 0n;
  let known = true;
  for (const row of snapshot.steps) {
    if (!scoped(row) || !jobs.has(row.runId) || !id(row.stepId) || !money(row.cost)) return unknown;
    const prior = steps.get(row.stepId)?.row;
    if (prior) {
      if (
        prior.runId !== row.runId ||
        prior.cost !== row.cost ||
        prior.promptTokens !== row.promptTokens ||
        prior.completionTokens !== row.completionTokens
      )
        return unknown;
      continue;
    }
    steps.set(row.stepId, { row, posted: 0n });
    if (count(row.promptTokens) && count(row.completionTokens)) {
      prompt += BigInt(row.promptTokens);
      completion += BigInt(row.completionTokens);
    } else known = false;
  }

  const calls = new Map<string, string>();
  for (const charge of snapshot.charges) {
    const step = steps.get(charge.stepId);
    const job = jobs.get(charge.runId);
    if (!scoped(charge) || !job || !step || step.row.runId !== charge.runId || charge.state !== "settled" || !money(charge.actual))
      return unknown;
    const prior = calls.get(charge.callId);
    if (prior !== undefined && prior !== charge.stepId) return unknown;
    if (prior === undefined) {
      calls.set(charge.callId, charge.stepId);
      step.posted += charge.actual;
    }
    // The job projection checks repeated call IDs for actor, amount and model conflicts.
    job.charges.push(charge);
  }
  // Conflicting evidence takes precedence over drift regardless of row order.
  let drift = false;
  const runs = [];
  let total = 0n;
  for (const [runId, job] of jobs) {
    const result = jobCostByAgent({ tenantId, runId }, job.cost, job.charges);
    if (result.status === "unknown") return unknown;
    if (result.status === "mismatch") {
      drift = true;
      continue;
    }
    total += job.cost;
    runs.push(result);
  }
  if (drift) return mismatch;
  for (const { row, posted } of steps.values()) if (row.cost !== posted) return mismatch;
  return {
    version,
    status: "matched",
    sessionId,
    revision,
    totalMicroUsd: total.toString(),
    calls: calls.size,
    runs,
    tokens: known ? { prompt: prompt.toString(), completion: completion.toString(), total: (prompt + completion).toString() } : null,
  } as const;
}
