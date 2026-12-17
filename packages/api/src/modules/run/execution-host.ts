// MOB-04: observation of orchestration in this API process, never the
// physical location of a model, an attached device or a particular tool.
type Claim = { tenantId: string; runId: string; runStepId: string; claimStartedAt?: Date };
type Snapshot = {
  id: string;
  status: string;
  steps: readonly { id: string; status: string; startedAt: Date | null }[];
};
const live = new Map<string, Set<{ observed: number }>>();
const enabled = () => process.env.RUN_EXECUTION_HOST === "true";
const key = (tenant: string, run: string, step: string, at: Date) =>
  JSON.stringify([tenant, run, step, at.getTime()]);

// Only a governed provider loop with a persisted claim can register. Keep
// overlapping executions separate so one finally cannot remove another.
export function observeServerLoop(ctx?: Claim) {
  if (!enabled() || !ctx?.tenantId || !ctx.runId || !ctx.runStepId ||
      !(ctx.claimStartedAt instanceof Date) || !Number.isFinite(ctx.claimStartedAt.getTime())) return;
  const id = key(ctx.tenantId, ctx.runId, ctx.runStepId, ctx.claimStartedAt);
  const peers = live.get(id) ?? new Set<{ observed: number }>();
  const marker = { observed: -Infinity };
  peers.add(marker);
  live.set(id, peers);
  return {
    turn() { marker.observed = performance.now(); },
    close() {
      peers.delete(marker);
      if (!peers.size && live.get(id) === peers) live.delete(id);
    },
  };
}

// GET /api/v1/runs/:id only. Recompute on every read. Unknown is deliberate
// for a dedicated worker, unverified desktop, mixed claims or a stalled turn.
export function executionHost(tenantId: string, run: Snapshot) {
  if (!enabled()) return {};
  const running = run.steps.filter(step => step.status === "RUNNING");
  const now = performance.now();
  const proven = run.status === "RUNNING" && running.length > 0 && running.every(step => {
    if (!(step.startedAt instanceof Date) || !Number.isFinite(step.startedAt.getTime())) return false;
    const peers = live.get(key(tenantId, run.id, step.id, step.startedAt));
    if (!peers || peers.size !== 1) return false;
    const age = now - [...peers][0].observed;
    return age >= 0 && age < 60_000;
  });
  return { executionHost: proven ? "server" : "unknown" };
}
