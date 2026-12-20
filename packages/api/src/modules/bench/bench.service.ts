/**
 * Bench service.
 *
 * `seedBenchSuites()` is idempotent — runs on API startup and on
 * every redeploy. Inserts missing suites and updates the tasks JSON
 * for existing ones so the suite content tracks the code.
 *
 * `runBenchSuite()` executes a single suite × provider × model
 * combination, scores each task with the LLM-as-judge rubric, and
 * persists a BenchRun row.
 *
 * Provider forcing (E2/T5 — D-010): the candidate call now carries an
 * `aiConfigOverride` so the requested provider×model REALLY serves the
 * run. Bench is admin-gated and tenant-less (no BYOK rows to draw from),
 * so keys resolve from the environment: `BENCH_<PROVIDER>_KEY` first,
 * then the system key the API already holds (`ANTHROPIC_API_KEY`,
 * `GROQ_API_KEY`, generic `<PROVIDER>_API_KEY`). A cloud combination
 * without any key is SKIPPED with a report — not an error.
 *
 * GOZ-10 (founder spending policy 2026-12-20): those environment keys are
 * platform keys, so a cloud candidate or judge is now refused (SKIPPED,
 * PLATFORM_SPEND_OFF) before any call; only local endpoints run. Each task
 * records the executed profile (served provider/model, role, applied effort,
 * judge), each run is held under an evaluation cost cap, and a completed run
 * is compared with the previous run of the same recorded profile and judge.
 *
 * BRA-P1-05-N2: SKIPPED and FAILED combinations leave an audit BenchRun row
 * (status + constant errorCode, scoresByTask [], score 0, cost 0, real
 * duration, no raw error text). The public leaderboard filters them out.
 */

import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { runWithoutTenant } from "../../lib/tenant-context";
import { env } from "../../config/env";
import { runAgentLoop } from "../agent/claude";
import { LOCAL_PROVIDERS, type AIClientConfig } from "../../services/ai-client";
import {
  assertReasoningEffortSupported,
  UnsupportedReasoningEffortError,
  type ReasoningEffort,
} from "../../services/reasoning-effort";
import { compareWithHistory, type BenchHistoryComparison } from "./bench-history";
import { BUILTIN_SUITES, type BenchTask } from "./suites";
import {
  BENCH_DEFAULT_MAX_COST_USD,
  BENCH_MAX_COST_CAP_USD,
  BENCH_ERROR_CODE,
  BENCH_RUN_STATUS,
  type BenchErrorCode,
} from "./bench-run-status";

export async function seedBenchSuites(): Promise<void> {
  // BR-P0-004: runs at server boot (index.ts) — no request, no tenant.
  return runWithoutTenant("boot:seed-bench-suites", () => seedBenchSuitesImpl());
}

async function seedBenchSuitesImpl(): Promise<void> {
  for (const def of BUILTIN_SUITES) {
    await prisma.benchSuite.upsert({
      where: { slug: def.slug },
      create: {
        slug: def.slug,
        name: def.name,
        description: def.description,
        tasks: def.tasks as any,
        maxScorePerTask: def.maxScorePerTask,
        isPublic: def.isPublic,
      },
      update: {
        name: def.name,
        description: def.description,
        tasks: def.tasks as any,
        maxScorePerTask: def.maxScorePerTask,
        isPublic: def.isPublic,
      },
    });
  }
  logger.info({ suites: BUILTIN_SUITES.length }, "Bench suites seeded");
}

export interface RunBenchOptions {
  suiteSlug: string;
  provider: BenchProviderName;
  model: string;
  notes?: string;
  /** GOZ-10: agent role the candidate is executed as (stated in its system
   * prompt and recorded per task). Absent = no role. */
  role?: string;
  /** GOZ-10: explicit reasoning effort, sent only where the exact endpoint
   * supports it (else the run is refused before any call). Absent = provider
   * default, recorded as unknown (null). */
  reasoningEffort?: ReasoningEffort;
  /** GOZ-10: judge model. Absent = the candidate's own local endpoint and
   * model (recorded per task, so history only compares like judges). */
  judge?: { provider: BenchProviderName; model: string };
  /** GOZ-10: evaluation cost cap for this run (candidate + judge, USD). */
  maxCostUsd?: number;
}

export type BenchProviderName =
  | "ANTHROPIC" | "OPENAI" | "GOOGLE" | "MISTRAL" | "GROQ" | "OPENROUTER"
  | "DEEPSEEK" | "KIMI" | "QWEN" | "OLLAMA" | "LMSTUDIO";

/** Discriminated result: a combination either ran and persisted a
 * BenchRun row, or was skipped (no key for a cloud provider) — skipping
 * is a report, not an error (plan T5 / D-010). */
export type RunBenchResult =
  | {
      skipped: false; runId: string; score: number; cost: number;
      /** GOZ-10: this run against the previous completed run of the same
       * recorded profile and judge; null when there is none. */
      history?: BenchHistoryComparison | null;
    }
  | { skipped: true; provider: BenchProviderName; model: string; reason: string };

interface TaskScore {
  taskId: string;
  score: number;
  judgeNotes: string;
  /** How tools reached the candidate model on this task's loop (E2/T5).
   * Persisted inside scoresByTask so the BenchRun row records what
   * actually happened on the wire. */
  toolUseMode: string | null;
  /** GOZ-10 executed profile: what actually served this task (loop-reported
   * provider/model; null when the loop did not report it). */
  provider: string | null;
  model: string | null;
  role?: string;
  /** Present only when an explicit effort was applied on the wire. */
  reasoningEffort?: ReasoningEffort;
  judgeProvider: string | null;
  judgeModel: string | null;
}


export class BenchCostCapError extends AppError {
  constructor() {
    super(409, "Bench evaluation cost cap reached");
    this.name = "BenchCostCapError";
  }
}

/** Bench key resolution (E2/T5 — plan §2.5/A3): bench is tenant-less, so
 * keys come from the environment. `BENCH_<PROVIDER>_KEY` wins (lets ops
 * point bench at a dedicated budget), falling back to the system key the
 * API already holds for its own operation. */
function resolveBenchApiKey(provider: BenchProviderName): string | undefined {
  const benchKey = process.env[`BENCH_${provider}_KEY`];
  if (benchKey) return benchKey;
  if (provider === "ANTHROPIC") return env.ANTHROPIC_API_KEY || undefined;
  if (provider === "GROQ") return env.GROQ_API_KEY || undefined;
  return process.env[`${provider}_API_KEY`] || undefined;
}

/**
 * Build the forced AIClientConfig for a bench combination — or null when
 * it cannot run here (cloud provider without any resolvable key). Local
 * providers (OLLAMA / LMSTUDIO) legitimately run keyless; their base URL
 * defaults to localhost and can be overridden with
 * `BENCH_<PROVIDER>_BASE_URL` for a remote inference box.
 */
export function resolveBenchProviderConfig(
  provider: BenchProviderName,
  model: string,
): AIClientConfig | null {
  // GOZ-10: a local endpoint never carries a platform/environment key (a key
  // would let an OpenAI-compatible paid service bill our account).
  const apiKey = LOCAL_PROVIDERS.has(provider) ? "" : resolveBenchApiKey(provider);
  if (!apiKey && !LOCAL_PROVIDERS.has(provider)) return null;
  const baseUrl = process.env[`BENCH_${provider}_BASE_URL`]?.trim() || undefined;
  return { provider, model, apiKey: apiKey ?? "", ...(baseUrl ? { baseUrl } : {}) };
}

/** GOZ-10: a bench endpoint counts as local only when it is a local provider
 * AND its base URL (when overridden) is loopback or a private network address.
 * A public host behind a local provider label is treated as a paid route. */
export function isLocalBenchEndpoint(config: AIClientConfig): boolean {
  if (!LOCAL_PROVIDERS.has(config.provider) || config.apiKey) return false;
  if (!config.baseUrl) return true; // provider default: localhost
  let host: string;
  try {
    const url = new URL(config.baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  // IPv6 unique-local (fc00::/7); names other than localhost are not trusted.
  return /^f[cd][0-9a-f]{2}:/.test(host);
}

/** BRA-ADAY-3: an identical non-completed outcome (same suite, provider,
 * model, status, errorCode) inside this window is audited once — a cron or
 * worker retrying a keyless / failing combination must not append a row per
 * tick. Uses the existing (provider, model, ranAt) index; no migration. */
export const BENCH_NONCOMPLETED_DEDUP_WINDOW_MS = 60 * 60 * 1000;

/** Best-effort audit row for a SKIPPED/FAILED combination. Never throws and
 * never stores the raw error — only a constant code. No row when the suite
 * itself is unknown (nothing to attach it to). Repeats of the same outcome
 * within BENCH_NONCOMPLETED_DEDUP_WINDOW_MS are not re-persisted (the
 * dedup lookup fails open: a lookup error still writes the row). */
async function recordNonCompletedRun(
  opts: RunBenchOptions,
  model: string,
  status: typeof BENCH_RUN_STATUS.FAILED | typeof BENCH_RUN_STATUS.SKIPPED,
  errorCode: BenchErrorCode,
  durationMs: number,
  costUsd = 0,
): Promise<void> {
  try {
    const suite = await prisma.benchSuite.findUnique({ where: { slug: opts.suiteSlug } });
    if (!suite) return;
    // A FAILED run that spent money keeps its row (spend trail); only
    // costless outcomes are deduplicated.
    if (costUsd <= 0) try {
      const dup = await prisma.benchRun.findFirst({
        where: {
          suiteId: suite.id,
          provider: opts.provider,
          model,
          status,
          errorCode,
          ranAt: { gte: new Date(Date.now() - BENCH_NONCOMPLETED_DEDUP_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (dup) {
        logger.debug(
          { provider: opts.provider, model, suite: opts.suiteSlug, status, errorCode },
          "Bench non-completed run deduplicated (same outcome within window)",
        );
        return;
      }
    } catch {
      /* fail open: dedup is an optimisation, never a reason to lose the audit row */
    }
    await prisma.benchRun.create({
      data: {
        suiteId: suite.id,
        provider: opts.provider,
        model,
        scoresByTask: [] as any,
        scoreNormalised: 0,
        costUsd,
        durationMs: Math.max(0, Math.round(durationMs)),
        notes: opts.notes,
        status,
        errorCode,
      },
    });
  } catch {
    logger.warn(
      { provider: opts.provider, model, suite: opts.suiteSlug, status, errorCode },
      "Bench non-completed run row could not be persisted",
    );
  }
}

export async function runBenchSuite(opts: RunBenchOptions): Promise<RunBenchResult> {
  const preflightAt = Date.now();
  const skip = async (errorCode: BenchErrorCode, reason: string): Promise<RunBenchResult> => {
    logger.warn(
      { provider: opts.provider, model: opts.model, suite: opts.suiteSlug, errorCode },
      "Bench combination skipped before any provider call",
    );
    await recordNonCompletedRun(opts, opts.model, BENCH_RUN_STATUS.SKIPPED, errorCode, Date.now() - preflightAt);
    return { skipped: true, provider: opts.provider, model: opts.model, reason };
  };
  const cap = opts.maxCostUsd ?? BENCH_DEFAULT_MAX_COST_USD;
  if (!Number.isFinite(cap) || cap < 0 || cap > BENCH_MAX_COST_CAP_USD) {
    throw new Error("Invalid bench cost cap");
  }
  const judgeTarget = opts.judge ?? { provider: opts.provider, model: opts.model };

  // GOZ-10 — founder spending policy 2026-12-20: paid calls on our (platform)
  // keys are OFF. Bench is tenant-less, so every cloud key it could use is a
  // platform/environment key: a cloud candidate OR judge is refused before a
  // single token is sent, whatever the flags. Local endpoints only.
  if (!LOCAL_PROVIDERS.has(opts.provider) || !LOCAL_PROVIDERS.has(judgeTarget.provider)) {
    return skip(
      BENCH_ERROR_CODE.PLATFORM_SPEND_OFF,
      "Cloud bench runs would be paid on platform keys, which the spending policy turns off; use a local candidate and judge",
    );
  }

  // Pre-flight BOTH config resolutions before spending a single token: a
  // missing judge would otherwise burn the whole candidate run and then fail
  // at scoring time. (Local providers are keyless; the key branches stay for
  // the day a customer-key route exists.)
  const candidateConfig = resolveBenchProviderConfig(opts.provider, opts.model);
  if (!candidateConfig) {
    return skip(
      BENCH_ERROR_CODE.NO_CANDIDATE_KEY,
      `No API key for ${opts.provider} — set BENCH_${opts.provider}_KEY (or ${opts.provider}_API_KEY) in the API environment`,
    );
  }
  const judgeConfig = resolveBenchProviderConfig(judgeTarget.provider, judgeTarget.model);
  if (!judgeConfig) {
    return skip(BENCH_ERROR_CODE.NO_JUDGE_KEY, `No key for the LLM-as-judge (${judgeTarget.provider})`);
  }
  if (!isLocalBenchEndpoint(candidateConfig) || !isLocalBenchEndpoint(judgeConfig)) {
    return skip(
      BENCH_ERROR_CODE.PLATFORM_SPEND_OFF,
      "A bench endpoint outside loopback or a private network could be a paid route; use a local candidate and judge",
    );
  }
  try {
    assertReasoningEffortSupported(candidateConfig, opts.reasoningEffort);
  } catch (err) {
    if (!(err instanceof UnsupportedReasoningEffortError)) throw err;
    return skip(
      BENCH_ERROR_CODE.UNSUPPORTED_EFFORT,
      `Explicit reasoning effort is unavailable for ${opts.provider}/${opts.model} at this endpoint`,
    );
  }

  const suite = await prisma.benchSuite.findUnique({ where: { slug: opts.suiteSlug } });
  if (!suite) throw new Error(`Bench suite "${opts.suiteSlug}" not found`);

  const tasks = suite.tasks as unknown as BenchTask[];
  const startedAt = Date.now();
  let totalCost = 0;
  const scores: TaskScore[] = [];
  // Actually-used candidate model as reported by the loop (post-hierarchy
  // resolution / provider echo) — persisted on the BenchRun row so the
  // leaderboard reflects what really ran, not what was merely requested.
  let actualModel = opts.model;
  // A call that reports no usable cost cannot be held under the cap.
  const charge = (cost: unknown) => {
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) throw new BenchCostCapError();
    totalCost += cost;
    if (totalCost > cap) throw new BenchCostCapError();
  };
  const roleLine = opts.role ? ` You are acting as the "${opts.role}" agent role.` : "";

  try {
    for (const task of tasks) {
      // 1) Have the candidate model answer the task — FORCED to the
      //    requested provider×model via aiConfigOverride (D-010).
      const answer = await runAgentLoop({
        systemPrompt:
          "You are an autonomous AI agent running inside Braavolabs." + roleLine +
          " Answer the user's question precisely. Keep responses focused and under 300 words.",
        userMessage: task.prompt,
        toolNames: [],
        model: opts.model,
        aiConfigOverride: candidateConfig,
        ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
      });
      if (answer.model) actualModel = answer.model;
      charge(answer.totalCostUsd);

      // 2) Have a fixed judge model score the answer against the rubric.
      const judge = await runAgentLoop({
        systemPrompt:
          "You are an impartial grader. Score the candidate's answer against the rubric on a 0..10 integer scale. " +
          "Respond as STRICT JSON: {\"score\": int, \"notes\": string}. " +
          "Penalise hallucination, missing required points, off-topic responses. " +
          "Award full marks only if every rubric criterion is satisfied.",
        userMessage:
          `RUBRIC:\n${task.rubric}\n\nCANDIDATE'S ANSWER:\n${answer.finalContent.slice(0, 4000)}`,
        toolNames: [],
        model: judgeTarget.model,
        aiConfigOverride: judgeConfig,
      });
      charge(judge.totalCostUsd);
      let parsed: { score?: number; notes?: string } | null = null;
      try {
        parsed = JSON.parse(judge.finalContent.trim());
      } catch {
        const match = judge.finalContent.match(/\{[\s\S]*\}/);
        if (match) {
          try {
            parsed = JSON.parse(match[0]);
          } catch {
            /* swallow */
          }
        }
      }
      const score = Math.max(0, Math.min(suite.maxScorePerTask, Math.round(Number(parsed?.score ?? 0))));
      // Executed effort: what the loop bound on the wire; an explicit request
      // only reaches here after the exact-endpoint check passed.
      const executedEffort =
        opts.reasoningEffort !== undefined ? (answer.effectiveReasoningEffort ?? opts.reasoningEffort) : undefined;
      scores.push({
        taskId: task.id,
        score,
        judgeNotes: String(parsed?.notes ?? "").slice(0, 400),
        toolUseMode: answer.toolUseMode ?? null,
        provider: answer.provider ?? null,
        model: answer.model ?? null,
        ...(opts.role ? { role: opts.role } : {}),
        ...(executedEffort ? { reasoningEffort: executedEffort } : {}),
        judgeProvider: judge.provider ?? null,
        judgeModel: judge.model ?? null,
      });
    }
  } catch (err) {
    // Keep the trace (code only — the raw error stays out of the row) and
    // rethrow so callers see the original failure unchanged.
    await recordNonCompletedRun(
      opts, actualModel, BENCH_RUN_STATUS.FAILED,
      err instanceof BenchCostCapError ? BENCH_ERROR_CODE.COST_CAP : BENCH_ERROR_CODE.RUN_ERROR,
      Date.now() - startedAt, totalCost,
    );
    throw err;
  }

  const maxTotal = tasks.length * suite.maxScorePerTask;
  const totalScore = scores.reduce((a, b) => a + b.score, 0);
  const normalised = maxTotal > 0 ? totalScore / maxTotal : 0;
  const durationMs = Date.now() - startedAt;

  const run = await prisma.benchRun.create({
    data: {
      suiteId: suite.id,
      // Truthful by construction: aiConfigOverride forced this exact
      // provider; `model` is the loop-reported actually-used model.
      provider: opts.provider,
      model: actualModel,
      // Per-task executed profile travels inside scoresByTask (Json) — no
      // schema change needed to persist it on the record.
      scoresByTask: scores as any,
      scoreNormalised: normalised,
      costUsd: totalCost,
      durationMs,
      notes: opts.notes,
    },
  });
  // History is advisory: a read failure never loses the completed run.
  const history = await compareWithHistory({
    suiteId: suite.id,
    maxScorePerTask: suite.maxScorePerTask,
    run: { id: run.id, ranAt: run.ranAt, provider: opts.provider, model: actualModel, scoresByTask: scores, scoreNormalised: normalised, costUsd: totalCost, durationMs },
  }).catch(() => null);
  return { skipped: false, runId: run.id, score: normalised, cost: totalCost, history };
}
