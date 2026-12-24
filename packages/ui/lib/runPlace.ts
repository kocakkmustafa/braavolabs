/**
 * MOB-04: where a running job is worked on (`requests/MOB-04-list.md`; the same rule as on the phone and the desktop).
 * The server sends `executionHost` only while its switch RUN_EXECUTION_HOST is on. An answer is a moment's picture.
 */
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export type RunPlaceView = { host: "server" | "computer" | "unknown"; computer?: string; until: number };

/** When each answer arrived: a row can be drawn again much later. Called where the answer comes in (`lib/api.ts`). */
const seen = new WeakMap<object, number>();
export function stampRuns<R>(answer: R, now = Date.now()): R {
  const runs = isObj(answer) && Array.isArray(answer.runs) ? answer.runs : [answer];
  for (const run of runs) if (run && typeof run === "object" && !seen.has(run)) seen.set(run, now);
  return answer;
}
export const arrivedAt = (run: object): number | undefined => seen.get(run);

export const LIST_MS = 60_000;
const DETAIL_MS = 15_000;

/** A list row: only the two exact words count, only while the run runs. A list never names the computer. */
export function listPlace(run: unknown, arrived: number): RunPlaceView | null {
  if (!isObj(run) || run.status !== "RUNNING" || (run.executionHost !== "server" && run.executionHost !== "computer")) return null;
  return { host: run.executionHost, until: arrived + LIST_MS };
}

/** The last signs of the computer that is proven to work on the one live step. For display only, never an address. */
function assignedComputer(run: Record<string, unknown>): { computer: string; ttlMs: number } | null {
  const a = run.executionAssignment, s = run.workSessionUsage;
  if (!run.id || !isObj(a) || !isObj(s) || s.version !== "work-session-usage.v1" || s.operation !== "replace" || s.closed !== false ||
      typeof s.sessionId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s.sessionId) || s.sessionId !== a.sessionId ||
      !Number.isSafeInteger(s.revision) || s.revision !== a.revision || (a.revision as number) < 1 || a.runId !== run.id ||
      !Array.isArray(s.jobs) || s.jobs.filter((j) => isObj(j) && j.runId === run.id).length !== 1 ||
      typeof a.computer !== "string" || !/^[a-f0-9]{12}$/.test(a.computer) ||
      typeof a.ttlMs !== "number" || !Number.isInteger(a.ttlMs) || a.ttlMs <= 0 || a.ttlMs > DETAIL_MS || !Array.isArray(run.steps)) return null;
  const active = run.steps.filter((step) => isObj(step) && step.status === "RUNNING") as Record<string, unknown>[];
  const step = active[0];
  if (active.length !== 1 || !step?.id || step.id !== a.stepId || typeof a.startedAt !== "string" || step.startedAt !== a.startedAt ||
      !Number.isFinite(Date.parse(a.startedAt))) return null;
  return { computer: a.computer, ttlMs: a.ttlMs };
}

/** The page of one run: the computer with its name when the same answer proves it; "unknown" when the server says so or the proof is missing. */
export function detailPlace(run: unknown, arrived: number): RunPlaceView | null {
  if (!isObj(run) || run.status !== "RUNNING") return null;
  const until = arrived + DETAIL_MS;
  if (run.executionHost === "server") return { host: "server", until };
  if (run.executionHost !== "computer" && run.executionHost !== "unknown") return null;
  const proven = run.executionHost === "computer" ? assignedComputer(run) : null;
  return proven ? { host: "computer", computer: proven.computer, until: arrived + proven.ttlMs } : { host: "unknown", until };
}
