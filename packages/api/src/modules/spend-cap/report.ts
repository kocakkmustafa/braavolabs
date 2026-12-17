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
