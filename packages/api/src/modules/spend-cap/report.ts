import { BUDGET_WARN_PCT } from "../company/budget";
import { type Balance, money } from "./reservation";

// Compare consecutive committed snapshots of the same authorized scope and period.
// Store emits on upward crossing only, keyed by the committing event and scope.
export function thresholdCrossing(scope: "company" | "project" | "agent", before: Balance, after: Balance) {
  function level(row: Balance) {
    if (!money(row.spent) || !money(row.open)) return null;
    if (row.limit === null) return 0;
    if (!money(row.limit)) return null;
    const exposure = row.spent + row.open;
    if (exposure >= row.limit) return 2;
    return exposure * 100n >= row.limit * BigInt(BUDGET_WARN_PCT) ? 1 : 0;
  }
  const from = level(before);
  const to = level(after);
  if (from === null || to === null) return { scope, status: "unknown" } as const;
  if (to <= from) return null;
  return { scope, status: to === 2 ? "exhausted" : "warn" } as const;
}

type Run = { tenantId: string; runId: string };
type Entry = Run & { callId: string; model: string; actual: bigint };

// Pure projection from one authorized, complete snapshot of existing posted charges.
// Never combine step totals with their constituent calls, or count holds as spend.
export function breakdown(run: Run, posted: bigint | null, rows: readonly Entry[]) {
  const version = "spend-breakdown.v1";
  const unknown = { version, status: "unknown" } as const;
  if (!money(posted) || !run.tenantId || !run.runId) return unknown;
  const seen = new Map<string, Entry>();
  const models = new Map<string, bigint>();
  let total = 0n;
  for (const row of rows) {
    if (row.tenantId !== run.tenantId || row.runId !== run.runId || !row.callId || !row.model || !money(row.actual)) return unknown;
    const prior = seen.get(row.callId);
    if (prior) {
      if (prior.model !== row.model || prior.actual !== row.actual) return unknown;
      continue;
    }
    seen.set(row.callId, row);
    total += row.actual;
    models.set(row.model, (models.get(row.model) ?? 0n) + row.actual);
  }
  if (total !== posted) return { version, status: "mismatch" } as const;
  return {
    version,
    status: "matched",
    totalMicroUsd: total.toString(),
    calls: seen.size,
    models: Array.from(models, ([model, value]) => ({ model, microUsd: value.toString() })),
  } as const;
}

type AgentCharge = Entry & { agentId: string };

// GOZ-04: only for an authorized run and its complete, server-attributed posted
// charges. Never infer an agent from a model name, job owner or current assignee.
export function jobCostByAgent(run: Run, posted: bigint | null, rows: readonly AgentCharge[]) {
  const version = "job-agent-cost.v1";
  const unknown = { version, status: "unknown" } as const;
  const validId = (value: unknown) => typeof value === "string" && value.length > 0 && value.trim() === value;
  if (!validId(run.tenantId) || !validId(run.runId)) return unknown;
  const actors = new Map<string, string>();
  const groups = new Map<string, { total: bigint; calls: number; models: Map<string, bigint> }>();
  for (const row of rows) {
    if (!validId(row.agentId) || !validId(row.model) || !validId(row.callId)) return unknown;
    const prior = actors.get(row.callId);
    if (prior !== undefined && prior !== row.agentId) return unknown;
    actors.set(row.callId, row.agentId);
  }
  // Existing reconciliation verifies scope, money, duplicate payloads and exact ledger equality.
  const job = breakdown(run, posted, rows);
  if (job.status !== "matched") return { version, status: job.status } as const;
  for (const row of rows) {
    if (!actors.delete(row.callId)) continue;
    const group = groups.get(row.agentId) ?? { total: 0n, calls: 0, models: new Map<string, bigint>() };
    group.total += row.actual;
    group.calls++;
    group.models.set(row.model, (group.models.get(row.model) ?? 0n) + row.actual);
    groups.set(row.agentId, group);
  }
  return {
    ...job,
    version,
    runId: run.runId,
    agents: Array.from(groups, ([agentId, group]) => ({
      agentId,
      calls: group.calls,
      microUsd: group.total.toString(),
      models: Array.from(group.models, ([model, value]) => ({ model, microUsd: value.toString() })),
    })),
  } as const;
}
