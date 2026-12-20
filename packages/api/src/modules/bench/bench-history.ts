/**
 * GOZ-10: compare a bench run with history.
 *
 * Only runs whose recorded profile (provider, model, role, effort — the same
 * unanimous per-task evidence the public leaderboard uses) AND recorded judge
 * match are comparable. Rows without that evidence (older runs, mixed tasks)
 * are never matched, so unknown dimensions are never guessed. Reads only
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

/** Comparison key: recorded profile plus recorded judge; null when either is unattributable. */
export function comparableKey(run: Pick<BenchHistoryRun, "provider" | "model" | "scoresByTask">, maxScorePerTask: number): string | null {
  const judge = recordedJudge(run.scoresByTask);
  if (!judge || !consistent(run)) return null;
  const profile = recordedProfile(run.scoresByTask, maxScorePerTask);
  // recordedProfile rejects invalid score rows; a present-but-unaccepted dimension stays unknown.
  const first = (run.scoresByTask as any[])[0];
  if ((first?.role ?? null) !== profile.role || (first?.reasoningEffort ?? null) !== profile.reasoningEffort) return null;
  return JSON.stringify([profileKey({ ...run, ...profile }), judge]);
}

/** Pure part: pick the latest earlier comparable run and compute deltas. */
export function compareRuns(
  run: BenchHistoryRun,
  history: BenchHistoryRun[],
  maxScorePerTask: number,
): BenchHistoryComparison | null {
  const key = comparableKey(run, maxScorePerTask);
  if (!key) return null;
  const matches = history.filter((h) => h.id !== run.id && comparableKey(h, maxScorePerTask) === key);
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
    select: { id: true, provider: true, model: true, scoresByTask: true, scoreNormalised: true, costUsd: true, durationMs: true, ranAt: true },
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
  return runs.map((run, i) => {
    const comparison = compareRuns(run, runs.slice(i + 1), maxScorePerTask);
    const judge = recordedJudge(run.scoresByTask);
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
      previous: comparison
        ? { runId: comparison.previousRunId, scoreDelta: comparison.scoreDelta, costDeltaUsd: comparison.costDeltaUsd, durationDeltaMs: comparison.durationDeltaMs }
        : null,
    };
  });
}
