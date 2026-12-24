import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { logger } from "../../lib/logger";

// MOB-04: observation of orchestration in a server process (this one, or a
// separate worker through a short Redis marker), never the physical location
// of a model, an attached device or a particular tool.
type Claim = { tenantId: string; runId: string; runStepId: string; claimStartedAt?: Date };
export type Snapshot = {
  id: string;
  status: string;
  steps: readonly { id: string; status: string; startedAt: Date | null }[];
};
const WINDOW_MS = 60_000;
const READ_MS = 500;
const live = new Map<string, Set<{ observed: number }>>();
const marked = new Set<string>();
const enabled = () => process.env.RUN_EXECUTION_HOST === "true";
const valid = (at: unknown): at is Date => at instanceof Date && Number.isFinite(at.getTime());
const key = (tenant: string, run: string, step: string, at: Date) => JSON.stringify([tenant, run, step, at.getTime()]);
const markerKey = (id: string) => "run:server-loop:v1:" + createHash("sha256").update(id).digest("hex");

// Loaded on first use: with the switch off nothing here opens a connection.
// One shared promise and one connection keep a loop's writes in call order,
// so the delete of close() always follows a turn() write still in flight.
let client: Promise<Redis> | undefined;
const redis = () => (client ??= import("../../lib/redis").then((m) => m.redis));
const send = (work: (r: Redis) => Promise<unknown>) => {
  redis()
    .then(work)
    .catch((err) => logger.debug({ err: (err as Error)?.message }, "server loop marker not written"));
};

// Only a governed provider loop with a persisted claim can register. Keep
// overlapping executions separate so one finally cannot remove another.
export function observeServerLoop(ctx?: Claim) {
  if (!enabled() || !ctx?.tenantId || !ctx.runId || !ctx.runStepId || !valid(ctx.claimStartedAt)) return;
  const id = key(ctx.tenantId, ctx.runId, ctx.runStepId, ctx.claimStartedAt);
  const peers = live.get(id) ?? new Set<{ observed: number }>();
  const marker = { observed: -Infinity };
  peers.add(marker);
  live.set(id, peers);
  return {
    turn() {
      marker.observed = performance.now();
      if (!enabled() || !peers.has(marker)) return;
      marked.add(id);
      // The time of the turn is the value: a write that Redis gets late (reconnect) proves nothing newer.
      const at = String(Date.now());
      send((r) => r.set(markerKey(id), at, "PX", WINDOW_MS));
    },
    close() {
      peers.delete(marker);
      if (peers.size || live.get(id) !== peers) return;
      live.delete(id);
      if (marked.delete(id)) send((r) => r.del(markerKey(id)));
    },
  };
}

/** Which of these claims another server process marked within the last minute. No answer in time is no proof. */
async function markers(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  let timer: NodeJS.Timeout | undefined;
  const none: (string | null)[] = [];
  try {
    const values = await Promise.race([
      // The client queues without end while it is disconnected; do not add reads to that queue.
      redis().then((r) => (r.status === "ready" ? r.mget(ids.map(markerKey)) : none)),
      new Promise<typeof none>((resolve) => {
        timer = setTimeout(() => resolve(none), READ_MS);
      }),
    ]);
    const now = Date.now();
    return new Set(ids.filter((_, i) => values[i] && now - Number(values[i]) < WINDOW_MS));
  } catch {
    return new Set();
  } finally {
    clearTimeout(timer);
  }
}

/** The runs whose every running step is proven to be worked on by a server process right now. Recomputed on
 * every read; one Redis read for all. A mixed claim, a stalled turn or anything unreadable is not proven. */
export async function serverRuns(tenantId: string, runs: readonly Snapshot[]): Promise<Set<string>> {
  if (!enabled()) return new Set();
  const now = performance.now();
  const candidates = new Map<string, string[]>();
  for (const run of runs) {
    const running = run.steps.filter((step) => step.status === "RUNNING");
    if (run.status !== "RUNNING" || !running.length) continue;
    const elsewhere: string[] = [];
    const possible = running.every((step) => {
      if (!valid(step.startedAt)) return false;
      const id = key(tenantId, run.id, step.id, step.startedAt);
      const peers = live.get(id);
      // A loop in this process is known exactly; its marker adds nothing.
      if (!peers) return elsewhere.push(id) > 0;
      if (peers.size !== 1) return false;
      const age = now - [...peers][0].observed;
      return age >= 0 && age < WINDOW_MS;
    });
    if (possible) candidates.set(run.id, elsewhere);
  }
  const seen = await markers([...candidates.values()].flat());
  return new Set([...candidates].filter(([, ids]) => ids.every((id) => seen.has(id))).map(([id]) => id));
}

export async function executionHost(tenantId: string, run: Snapshot): Promise<{ executionHost?: "server" | "unknown" }> {
  if (!enabled()) return {};
  return { executionHost: (await serverRuns(tenantId, [run])).has(run.id) ? "server" : "unknown" };
}
