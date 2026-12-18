/**
 * Bench compare wiring (BRA-P1-05-N1): fixed bench set x 2-3 models ->
 * per-model accuracy / cost / latency + `summarizeCompareMetrics` summary.
 *
 * Provider is a DETERMINISTIC FAKE (no network, no keys, no DB, no clock):
 * scores, costs and latencies derive from a hash of provider/model/suite and explicit role/effort and
 * the latency is read from a virtual clock the fake advances. Nothing is
 * persisted (BenchRun has no tenant column), so there is no tenant data to
 * leak; the response carries only measurements, never prompts, keys or URLs.
 * Fake behaviours (for failure-path coverage): model names starting with
 * `fake-error` fail, `fake-timeout` never settles (cut by the timeout),
 * `fake-skip` reports the provider as not configured.
 */
import { runAccuracyBench, type AccuracyRecord } from "./bench-accuracy";
import type { RunBenchOptions, RunBenchResult } from "./bench.service";
import { summarizeCompareMetrics, type CompareMetrics } from "../../services/compare-metrics";
import { profileKey, type BenchSelection } from "./bench-profile";
import { BUILTIN_SUITES } from "./suites";

export const BENCH_COMPARE_SUITE_SLUGS = BUILTIN_SUITES.map((s) => s.slug);
/** Flip to false (derive per run) when a real provider replaces the fake. */
const SIMULATED = true;
export const DEFAULT_COMPARE_TIMEOUT_MS = 5_000;
export const DEFAULT_COMPARE_MAX_COST_USD = 0.25;

/** FNV-1a, deterministic across runs and platforms. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

type Dimensions = { role: string | null; reasoningEffort: BenchSelection["reasoningEffort"] | null };
const dimensions = (c: BenchSelection): Dimensions => ({ role: c.role ?? null, reasoningEffort: c.reasoningEffort ?? null });

export interface BenchCompareResponse {
  suite: string;
  provider: "fake";
  /** Always true while the provider is the deterministic fake; becomes false
   * only when a real provider is wired in (separate work item). */
  simulated: boolean;
  candidates: Array<
    Dimensions & {
      /** Same flag per row: scores/costs/latencies are NOT real measurements. */
      simulated: boolean;
      provider: string;
      model: string;
      status: AccuracyRecord["status"];
      scoreNormalised: number | null;
      durationMs: number | null;
      costUsd: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
    }
  >;
  metrics: CompareMetrics & { candidates: Array<CompareMetrics["candidates"][number] & Dimensions> };
  totalCostUsd: number;
  budgetExceeded: boolean;
}

const STATUS_REASON: Record<Exclude<AccuracyRecord["status"], "ok">, string> = {
  error: "run failed",
  skipped: "skipped",
  budget_skipped: "skipped: budget",
};

export async function runBenchCompare(opts: {
  suiteSlug: string;
  candidates: BenchSelection[];
  maxCostUsd?: number;
  timeoutMs?: number;
}): Promise<BenchCompareResponse> {
  const maxCostUsd = opts.maxCostUsd ?? DEFAULT_COMPARE_MAX_COST_USD;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_COMPARE_TIMEOUT_MS;
  let virtualNow = 0;
  const tokensByModel = new Map<string, { input: number; output: number }>();
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0 || maxCostUsd > 1) throw new Error("Invalid simulated bench cap");
  const sample = (c: BenchSelection) => {
    // Preserve the original fixture for dimensionless requests.
    const h = hash(
      c.role === undefined && c.reasoningEffort === undefined
        ? `${opts.suiteSlug}|${c.provider}|${c.model}`
        : JSON.stringify([opts.suiteSlug, profileKey(c)]),
    );
    const input = 200 + (h % 400);
    const output = 100 + ((h >>> 8) % 300);
    return { h, input, output, micros: (input + output) * 20 }; // existing fake rate, never a provider price
  };

  const fake = async (o: RunBenchOptions & BenchSelection): Promise<RunBenchResult> => {
    if (o.model.startsWith("fake-skip")) return { skipped: true, provider: o.provider, model: o.model, reason: "skipped" };
    if (o.model.startsWith("fake-error")) throw new Error("fake provider error");
    if (o.model.startsWith("fake-timeout")) return new Promise<RunBenchResult>(() => undefined);
    const { h, input, output, micros } = sample(o);
    tokensByModel.set(profileKey(o), { input, output });
    virtualNow += 120 + ((h >>> 4) % 900);
    return {
      skipped: false,
      runId: `fake-${h.toString(16)}`,
      score: ((h >>> 12) % 1001) / 1000,
      cost: micros / 1e6,
    };
  };

  const guarded = async (o: RunBenchOptions & BenchSelection): Promise<RunBenchResult> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fake(o),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            virtualNow += timeoutMs;
            reject(new Error("timeout"));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const result = await runAccuracyBench({
    suiteSlug: opts.suiteSlug,
    candidates: opts.candidates,
    maxCostUsd,
    simulation: { run: guarded, micros: (c) => sample(c).micros },
    now: () => virtualNow,
  });

  const successes = result.records.filter((r) => r.status === "ok");
  const failures = result.records.filter((r) => r.status !== "ok");
  const perModel = successes.map((r) => {
    const tokens = tokensByModel.get(profileKey(r));
    if (!tokens || r.costUsd === null) throw new Error("Incomplete simulated measurement");
    return {
      provider: r.provider as never,
      model: r.model,
      answer: "",
      tokens,
      costUsd: r.costUsd,
      durationMs: r.durationMs,
    };
  });
  const failed = failures.map((r) => ({
    provider: r.provider as never,
    model: r.model,
    error: STATUS_REASON[r.status as Exclude<AccuracyRecord["status"], "ok">],
  }));
  const metrics = summarizeCompareMetrics(
    { perModel, failed, synthesizer: null, totalCostUsd: result.totalCostUsd, budgetExceeded: result.budgetExceeded },
    { maxCostUsd },
  );

  return {
    suite: result.suiteSlug,
    provider: "fake",
    simulated: SIMULATED,
    candidates: result.records.map((r) => {
      const t = tokensByModel.get(profileKey(r));
      const ok = r.status === "ok";
      return {
        simulated: SIMULATED,
        ...dimensions(r),
        provider: r.provider,
        model: r.model,
        status: r.status,
        scoreNormalised: r.scoreNormalised,
        durationMs: ok ? r.durationMs : null,
        costUsd: ok ? r.costUsd : null,
        inputTokens: ok ? (t?.input ?? null) : null,
        outputTokens: ok ? (t?.output ?? null) : null,
      };
    }),
    metrics: {
      ...metrics,
      // The shared summary emits successes first, then failures.
      candidates: metrics.candidates.map((metric, i) => ({
        ...metric,
        ...dimensions(i < successes.length ? successes[i] : failures[i - successes.length]),
      })),
    },
    totalCostUsd: result.totalCostUsd,
    budgetExceeded: result.budgetExceeded,
  };
}
