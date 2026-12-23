/**
 * GOZ-10: compare a bench run with history.
 *
 * Only runs whose recorded profile (provider, model, role, effort — the same
 * unanimous per-task evidence the public leaderboard uses) AND recorded judge
 * match are comparable. Rows without that evidence (older runs, mixed tasks)
 * are never matched, so unknown dimensions are never guessed. The rubric
 * fingerprint (bench-rubric.ts) must be equal too; rows from before it was
 * recorded (null) compare only with each other. Reads only
 * COMPLETED rows; FAILED/SKIPPED audit rows stay out.
 */
import { prisma } from "../../lib/db";
import { BENCH_RUN_STATUS } from "./bench-run-status";
import { profileKey, recordedJudge, recordedProfile } from "./bench-profile";

export const BENCH_HISTORY_WINDOW = 200;

export interface BenchHistoryRun {
  id: string;
  provider: string;
  model: string;
  scoresByTask: unknown;
  scoreNormalised: number;
  costUsd: unknown;
  durationMs: number;
  ranAt?: Date;
  /** Fingerprint of the questions and scoring rules; null on older rows. */
  rubricHash?: string | null;
}

export interface BenchHistoryComparison {
  /** Comparable earlier runs found within the window. */
  comparableRuns: number;
  previousRunId: string;
  previousRanAt: string | null;
  scoreDelta: number;
  /** Null when either cost is not a finite number. */
  costDeltaUsd: number | null;
  durationDeltaMs: number;
}

const usd = (v: unknown) => Number(v);

/** Every task must agree on each dimension, absence included, and record the
 * row's served provider/model: a mixed run is unknown, not "no role". */
function consistent(run: Pick<BenchHistoryRun, "provider" | "model" | "scoresByTask">): boolean {
  const tasks = run.scoresByTask;
  if (!Array.isArray(tasks) || !tasks.length) return false;
  const shape = (t: any) => JSON.stringify([t?.provider, t?.model, t?.role ?? null, t?.reasoningEffort ?? null]);
  const first = shape(tasks[0]);
  return tasks.every((t) => shape(t) === first) && (tasks[0] as any)?.provider === run.provider && (tasks[0] as any)?.model === run.model;
}

/** Comparison key: recorded profile, judge, task set and rubric; null when either is unattributable. */
export function comparableKey(run: Pick<BenchHistoryRun, "provider" | "model" | "scoresByTask" | "rubricHash">, maxScorePerTask: number): string | null {
  const judge = recordedJudge(run.scoresByTask);
  if (!judge || !consistent(run)) return null;
  const profile = recordedProfile(run.scoresByTask, maxScorePerTask);
  // recordedProfile rejects invalid score rows; a present-but-unaccepted dimension stays unknown.
  const first = (run.scoresByTask as any[])[0];
  if ((first?.role ?? null) !== profile.role || (first?.reasoningEffort ?? null) !== profile.reasoningEffort) return null;
  // The task set is part of the key: a suite whose tasks changed is a different test.
  const taskIds = (run.scoresByTask as any[]).map((t) => String(t?.taskId)).sort();
  return JSON.stringify([profileKey({ ...run, ...profile }), judge, taskIds, run.rubricHash ?? null]);
}

/** Pure part: pick the latest earlier comparable run and compute deltas. */
export function compareRuns(
  run: BenchHistoryRun,
  history: BenchHistoryRun[],
  maxScorePerTask: number,
): BenchHistoryComparison | null {
  const key = comparableKey(run, maxScorePerTask);
  if (!key) return null;
  // Only strictly earlier runs (a concurrent later run is never "previous").
  const earlier = (h: BenchHistoryRun) => !run.ranAt || !h.ranAt || h.ranAt.getTime() < run.ranAt.getTime();
  const matches = history.filter((h) => h.id !== run.id && earlier(h) && comparableKey(h, maxScorePerTask) === key);
  const previous = matches[0];
  if (!previous) return null;
  const cost = usd(run.costUsd) - usd(previous.costUsd);
  return {
    comparableRuns: matches.length,
    previousRunId: previous.id,
    previousRanAt: previous.ranAt ? previous.ranAt.toISOString() : null,
    scoreDelta: run.scoreNormalised - previous.scoreNormalised,
    costDeltaUsd: Number.isFinite(cost) ? cost : null,
    durationDeltaMs: run.durationMs - previous.durationMs,
  };
}

/** Newest-first completed runs of the same suite, provider and model. */
export async function loadHistory(suiteId: string, provider: string, model: string): Promise<BenchHistoryRun[]> {
  return prisma.benchRun.findMany({
    where: { suiteId, provider: provider as never, model, status: BENCH_RUN_STATUS.COMPLETED },
    orderBy: { ranAt: "desc" },
    take: BENCH_HISTORY_WINDOW,
    select: { id: true, provider: true, model: true, scoresByTask: true, scoreNormalised: true, costUsd: true, durationMs: true, ranAt: true, rubricHash: true },
  });
}

export async function compareWithHistory(opts: {
  suiteId: string;
  maxScorePerTask: number;
  run: BenchHistoryRun;
}): Promise<BenchHistoryComparison | null> {
  const history = await loadHistory(opts.suiteId, opts.run.provider, opts.run.model);
  return compareRuns(opts.run, history, opts.maxScorePerTask);
}

/** Public history series: each run with its recorded profile, judge and the
 * delta to the previous comparable run (null when none or unattributable). */
export function historySeries(runs: BenchHistoryRun[], maxScorePerTask: number) {
  // Keys once per run (linear parse work), then each run's previous match.
  const keys = runs.map((run) => comparableKey(run, maxScorePerTask));
  return runs.map((run, i) => {
    const j = keys[i] ? keys.indexOf(keys[i], i + 1) : -1;
    const previous = j >= 0 ? runs[j] : undefined;
    const judge = recordedJudge(run.scoresByTask);
    const cost = previous ? usd(run.costUsd) - usd(previous.costUsd) : NaN;
    return {
      id: run.id,
      provider: run.provider,
      model: run.model,
      ...recordedProfile(run.scoresByTask, maxScorePerTask),
      judge: judge ? (JSON.parse(judge) as [string, string]).join("/") : null,
      scoreNormalised: run.scoreNormalised,
      costUsd: usd(run.costUsd),
      durationMs: run.durationMs,
      ranAt: run.ranAt ? run.ranAt.toISOString() : null,
      previous: previous
        ? {
            runId: previous.id,
            scoreDelta: run.scoreNormalised - previous.scoreNormalised,
            costDeltaUsd: Number.isFinite(cost) ? cost : null,
            durationDeltaMs: run.durationMs - previous.durationMs,
          }
        : null,
    };
  });
}
