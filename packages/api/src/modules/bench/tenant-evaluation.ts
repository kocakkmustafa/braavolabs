/**
 * GOZ-10: a customer measures which role, model or effort works best for them,
 * on their OWN key, under a cost cap. See tenant-evaluation.md.
 *
 * Money rules:
 *  - only the tenant's own provider links (listTenantProviderLinks), never an
 *    environment, trial or platform key;
 *  - before each request the spend so far plus this request's worst case must
 *    fit the cap, and that sum is stored before the request leaves;
 *  - a request whose price cannot be bounded is refused, never counted as zero;
 *  - PROVIDER_SPEND_CAP must be on: it makes each call exactly one wire request.
 *
 * Results live in eval_results (company-scoped), one row per candidate. They
 * never enter bench_runs, whose completed rows are public.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { memberCompany, requireMemberCompany } from "../../lib/company-scope";
import { ROLE_RANK, roleCan, type AppRole } from "../../lib/rbac";
import { tenantBudgetSet } from "../../lib/provider-authority";
import { SpendBlocked } from "../../lib/provider-reservation";
import { ScopeStopError } from "../pipeline/scope-stop-guard";
import { isRetiredRefusal } from "../../lib/retired-models";
import { AppError } from "../../middleware/error";
import { isModelCompatibleWithProvider, LOCAL_PROVIDERS, type AIProviderType } from "../../services/ai-client";
import { listTenantProviderLinks, type ProviderChainLink } from "../../services/provider-chain";
import { assertReasoningEffortSupported, UnsupportedReasoningEffortError, type ReasoningEffort } from "../../services/reasoning-effort";
import { TeamModelDenied, withTeamActor } from "../../services/team-model-policy";
import { runAgentLoop } from "../agent/claude";
import { checkScopeLatch, retryOnce } from "../governance/scope-stop";
import { measureCall, samePricedModel, settledMicros, worstCaseMicros } from "../spend-cap/route-policy";
import { providerBoundRisks } from "../spend-cap/run-cost-quote";
import { EVALUATION_SUITE_PREFIX as SUITE_PREFIX } from "./bench-run-status";
import { comparableKey, historySeries, type BenchHistoryRun } from "./bench-history";
import { candidateSystemPrompt, JUDGE_SYSTEM_PROMPT, judgeUserMessage, parseVerdict, rubricHash } from "./bench-rubric";
import { BUILTIN_SUITES } from "./suites";

export type EvaluationActor = { tenantId: string; userId: string; role: string };
export type EvaluationTarget = { provider: AIProviderType; model: string };
export type EvaluationCandidate = EvaluationTarget & { role?: string; reasoningEffort?: ReasoningEffort };
export type EvaluationRequest = {
  companyId: string; suite: string; selections: EvaluationCandidate[]; judge: EvaluationTarget; maxCostUsd: number;
};

/** Why a candidate has no score. Constant codes: no provider text is stored or returned. */
export const EVALUATION_ERROR = {
  NO_KEY: "NO_KEY",
  UNSUPPORTED_EFFORT: "UNSUPPORTED_EFFORT",
  COST_UNBOUNDED: "COST_UNBOUNDED",
  COST_CAP: "COST_CAP",
  BUDGET_SET: "BUDGET_SET",
  MODEL_NOT_ALLOWED: "MODEL_NOT_ALLOWED",
  MODEL_NOT_OFFERED: "MODEL_NOT_OFFERED",
  STOPPED: "STOPPED",
  /** The answer was empty or cut at the output limit: a score would measure the limit, not the profile. */
  OUTPUT_LIMIT: "OUTPUT_LIMIT",
  JUDGE_ERROR: "JUDGE_ERROR",
  RUN_ERROR: "RUN_ERROR",
} as const;
type EvaluationError = (typeof EVALUATION_ERROR)[keyof typeof EVALUATION_ERROR];

/** Output tokens of one answer or verdict (reasoning included). */
const MAX_OUTPUT_TOKENS = 2048;
/** No sign of life for this long: the process that ran it is gone. Longer than any single call may take. */
export const EVALUATION_STALE_MS = 15 * 60 * 1000;
/**
 * The price table is per model name, so a listed price counts only for a provider
 * whose own catalogue has the model. GLM on Cerebras is listed at Zhipu's price.
 */
const pricedHere = ({ provider, model }: EvaluationTarget) => settledMicros(model, 1, 1) !== null &&
  isModelCompatibleWithProvider(provider, model) && !(provider === "CEREBRAS" && /^glm/i.test(model.trim()));
/** The Anthropic SDK would send the customer's key to this server's gateway, at an unknown price. */
const serverRoutesAnthropic = () => !!process.env.ANTHROPIC_BASE_URL;
const VERSION = "bench-evaluation.v1";

class Refused extends Error {
  constructor(readonly code: EvaluationError) { super(code); }
}

const target = z.object({ provider: z.string(), model: z.string() });
const scoredTask = target.extend({
  taskId: z.string(), score: z.number(), judgeNotes: z.string(), role: z.string().optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(), judgeProvider: z.string(), judgeModel: z.string(),
});
const detailsSchema = z.object({
  version: z.literal(VERSION),
  evaluationId: z.string(),
  index: z.number().int(),
  status: z.enum(["PENDING", "RUNNING", "COMPLETED", "FAILED"]),
  errorCode: z.nativeEnum(EVALUATION_ERROR).nullable(),
  candidate: target.extend({ role: z.string().nullable(), reasoningEffort: z.enum(["low", "medium", "high"]).nullable() }),
  judge: target,
  rubricHash: z.string(),
  taskCount: z.number().int(),
  scoresByTask: z.array(scoredTask),
  /** Spend of this candidate and its judge calls; while running it includes the worst case of the open request. */
  costMicros: z.number().int().nonnegative(),
  /** True when part of costMicros is a worst case because the provider reported no usable usage. */
  costEstimated: z.boolean(),
  maxCostUsd: z.number(),
  durationMs: z.number(),
  startedBy: z.string(),
  heartbeatAt: z.string(),
});
type Details = z.infer<typeof detailsSchema>;

const suiteOf = (slug: string) => {
  const suite = BUILTIN_SUITES.find(s => s.slug === slug);
  if (!suite) throw new AppError(404, "Suite not found");
  return { ...suite, rubricHash: rubricHash(suite.tasks, suite.maxScorePerTask)! };
};

const COMPANY_ONLY = { pipeline: { pipelineType: "SEQUENTIAL", managerAgentId: null, steps: [] }, steps: [] };

/**
 * The tenant's own link for this provider with the requested model, or a
 * refusal. Read again before every request, so a removed key stops the spend.
 */
async function resolveTarget(tenantId: string, want: EvaluationCandidate): Promise<{ link: ProviderChainLink; free: boolean }> {
  const found = (await listTenantProviderLinks(tenantId)).find(l => l.provider === want.provider);
  if (!found) throw new Refused("NO_KEY");
  const link = { ...found, config: { ...found.config, model: want.model } };
  try {
    assertReasoningEffortSupported(link.config, want.reasoningEffort);
  } catch {
    throw new Refused("UNSUPPORTED_EFFORT");
  }
  // Providers and endpoints whose bill can pass what we can calculate, and models without a listed price.
  if (providerBoundRisks([{ provider: want.provider, baseUrl: link.config.baseUrl }]).length) throw new Refused("COST_UNBOUNDED");
  const free = LOCAL_PROVIDERS.has(want.provider);
  if (!free && !pricedHere(want)) throw new Refused("COST_UNBOUNDED");
  if (want.provider === "ANTHROPIC" && serverRoutesAnthropic()) throw new Refused("COST_UNBOUNDED");
  return { link, free };
}

/** The company while it is active and this person may still spend there (same rule as the route's permission). */
const SPENDING_ROLES = (Object.keys(ROLE_RANK) as AppRole[]).filter(role => roleCan(role, "settings:ai-config"));
const spender = ({ tenantId, userId }: EvaluationActor) => ({
  tenantId, status: "ACTIVE" as const,
  members: { some: { tenantId, userId, user: { tenantId, role: { in: SPENDING_ROLES } } } },
});

/** Validate, store the rows and start. Returns at once; the work continues in this process. */
export async function startEvaluation(actor: EvaluationActor, req: EvaluationRequest): Promise<{ evaluationId: string; done: Promise<void> }> {
  const { tenantId, userId } = actor;
  const suite = suiteOf(req.suite);
  await requireMemberCompany(req.companyId, actor);
  if (!await prisma.company.findFirst({ where: { id: req.companyId, ...spender(actor) }, select: { id: true } })) {
    throw new AppError(409, "This company is not active");
  }
  if (!(await checkScopeLatch(COMPANY_ONLY, tenantId, req.companyId)).allowed) {
    throw new AppError(409, "A stop is active for this company");
  }
  // A budget needs every call held against it; calls without a run cannot be (MAL-01), so nothing is sent.
  if (await tenantTx(tx => tenantBudgetSet(tx, tenantId))) {
    throw new AppError(409, "Evaluations are not available while a spending budget is set");
  }
  for (const want of [...req.selections, req.judge]) {
    try {
      await resolveTarget(tenantId, want);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      throw new AppError(409, `${REFUSAL[err.code] ?? "Not available"}: ${want.provider}/${want.model}`);
    }
  }
  const evaluationId = randomUUID();
  const rows = req.selections.map((c, index) => ({
    id: randomUUID(),
    details: {
      version: VERSION, evaluationId, index, status: "PENDING", errorCode: null,
      candidate: { provider: c.provider, model: c.model, role: c.role ?? null, reasoningEffort: c.reasoningEffort ?? null },
      judge: { provider: req.judge.provider, model: req.judge.model }, rubricHash: suite.rubricHash, taskCount: suite.tasks.length,
      scoresByTask: [], costMicros: 0, costEstimated: false, maxCostUsd: req.maxCostUsd, durationMs: 0, startedBy: userId,
      heartbeatAt: new Date().toISOString(),
    } satisfies Details as Details,
  }));
  await tenantTx(async tx => {
    await tx.evalResult.createMany({ data: rows.map(r => ({
      id: r.id, companyId: req.companyId, suite: SUITE_PREFIX + suite.slug, testName: testName(r.details), passed: false,
      details: r.details as unknown as Prisma.InputJsonValue,
    })) });
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "bench.evaluation.start", resource: "bench-evaluation",
      resourceId: evaluationId, details: { companyId: req.companyId, suite: suite.slug, maxCostUsd: req.maxCostUsd,
        candidates: rows.map(r => r.details.candidate), judge: rows[0].details.judge } } });
  });
  // The company's team model policy reads this binding at every dispatch.
  const done = withTeamActor(actor, req.companyId, () => execute(actor, req, suite, rows))
    .catch(err => { logger.error({ err, tenantId, evaluationId }, "Evaluation ended without a recorded result"); });
  return { evaluationId, done };
}

const REFUSAL: Partial<Record<EvaluationError, string>> = {
  NO_KEY: "No key of your own is connected for this provider",
  UNSUPPORTED_EFFORT: "This model does not support a reasoning effort setting",
  COST_UNBOUNDED: "The cost of this model cannot be limited in advance",
};

/** Same text for the same profile, readable in the governance list. */
const testName = (d: Details) =>
  [d.candidate.provider, d.candidate.model, d.candidate.role, d.candidate.reasoningEffort].filter(Boolean).join(" / ");

async function execute(
  actor: EvaluationActor, req: EvaluationRequest, suite: ReturnType<typeof suiteOf>, rows: { id: string; details: Details }[],
): Promise<void> {
  const { tenantId, userId } = actor;
  const cap = Math.floor(req.maxCostUsd * 1e6);
  /** Spend of the finished candidates; the current one is on its row. */
  let before = 0;

  const save = (row: { id: string; details: Details }, extra: { passed?: boolean; score?: number } = {}, spending = false) => {
    row.details.heartbeatAt = new Date().toISOString();
    return prisma.evalResult.updateMany({
      where: { id: row.id, companyId: req.companyId, company: spending ? spender(actor) : { tenantId } },
      data: { ...extra, details: row.details as unknown as Prisma.InputJsonValue },
    });
  };

  /** One request on the customer's key, inside the cap. */
  const call = async (row: { id: string; details: Details }, want: EvaluationCandidate, systemPrompt: string, userMessage: string) => {
    const d = row.details;
    const { link, free } = await resolveTarget(tenantId, want);
    const bound = measureCall({ system: systemPrompt, messages: [{ role: "user", content: userMessage }], maxOutputTokens: MAX_OUTPUT_TOKENS });
    const worst = free ? 0 : Number(worstCaseMicros(want.model, bound) ?? NaN);
    if (!Number.isSafeInteger(worst)) throw new Refused("COST_UNBOUNDED");
    if (before + d.costMicros + worst > cap) throw new Refused("COST_CAP");
    if (!(await checkScopeLatch(COMPANY_ONLY, tenantId, req.companyId)).allowed) throw new Refused("STOPPED");
    const spent = d.costMicros;
    // Stored before the request leaves: if this process dies, the row already carries the possible cost.
    d.costMicros = spent + worst;
    // No row: the company is gone or paused, or this person may no longer spend there.
    const allowed = await save(row, {}, true).then(r => r.count === 1, err => { d.costMicros = spent; throw err; });
    if (!allowed) { d.costMicros = spent; throw new Refused("STOPPED"); }
    let result: Awaited<ReturnType<typeof runAgentLoop>>;
    try {
      result = await runAgentLoop({
        systemPrompt, userMessage, toolNames: [], maxTurns: 1, maxTokens: MAX_OUTPUT_TOKENS,
        budgetUsd: Math.max(1, cap - before - spent) / 1e6,
        aiConfigOverride: link.config, overrideSource: link.source, tenantId, companyId: req.companyId,
        ...(want.reasoningEffort ? { reasoningEffort: want.reasoningEffort } : {}),
      });
    } catch (err) {
      const notSent = err instanceof SpendBlocked || err instanceof TeamModelDenied || err instanceof UnsupportedReasoningEffortError
        || (err instanceof ScopeStopError && !err.afterSend);
      if (notSent) d.costMicros = spent;
      else if (!free) d.costEstimated = true; // It may have reached the provider: the worst case stays counted.
      throw err;
    }
    // A team policy may lower or set the effort; the score would then be recorded under the wrong profile.
    // The judge is not measured: every profile meets the same one.
    const changed = want !== req.judge && result.effectiveReasoningEffort !== undefined && result.effectiveReasoningEffort !== want.reasoningEffort;
    const answered = result.turns[0]?.answeredModel ?? want.model;
    if (free) return result;
    const usage = result.totalOutputTokens > 0 && !result.turns.some(t => t.usageIncomplete) ? settledMicros(want.model, result.totalInputTokens, result.totalOutputTokens, result.turns[0]) : null;
    if (usage === null || !samePricedModel(want.model, answered)) {
      d.costEstimated = true; // Unknown usage or another model answered: the worst case stays counted.
    } else {
      // The higher of the list price and the loop's own metering; toFixed drops what a float adds to a whole micro-unit.
      d.costMicros = spent + Math.max(Number(usage), Math.ceil(Number(((Number(result.totalCostUsd) || 0) * 1e6).toFixed(3))));
    }
    if (!samePricedModel(want.model, answered)) throw new Refused("RUN_ERROR");
    if (changed) throw new Refused("MODEL_NOT_ALLOWED");
    return result;
  };

  for (const row of rows) {
    const d = row.details;
    const c = req.selections[d.index];
    const startedAt = Date.now();
    d.status = "RUNNING";
    try {
      for (const task of suite.tasks) {
        const answer = await call(row, c, candidateSystemPrompt(c.role), task.prompt);
        if (!answer.finalContent.trim() || answer.turns.at(-1)?.stopReason === "max_tokens") throw new Refused("OUTPUT_LIMIT");
        let verdict: number | null;
        let notes = "";
        try {
          const judged = await call(row, req.judge, JUDGE_SYSTEM_PROMPT, judgeUserMessage(task.rubric, answer.finalContent));
          const parsed = parseVerdict(judged.finalContent);
          // The raw text only when it is not JSON: a sub-score inside a valid verdict is not the verdict.
          verdict = readScore(parsed?.score, parsed ? "" : judged.finalContent, suite.maxScorePerTask);
          notes = typeof parsed?.notes === "string" ? storable(parsed.notes.slice(0, 400)) : "";
        } catch (err) {
          throw err instanceof Refused || refusalOf(err) !== "RUN_ERROR" ? err : new Refused("JUDGE_ERROR");
        }
        // No readable verdict is not a score of zero.
        if (verdict === null) throw new Refused("JUDGE_ERROR");
        d.scoresByTask.push({
          taskId: task.id, score: verdict, judgeNotes: notes, provider: c.provider, model: c.model,
          ...(c.role ? { role: c.role } : {}), ...(c.reasoningEffort ? { reasoningEffort: c.reasoningEffort } : {}),
          judgeProvider: req.judge.provider, judgeModel: req.judge.model,
        });
      }
      d.status = "COMPLETED";
    } catch (err) {
      d.status = "FAILED";
      d.errorCode = refusalOf(err);
      if (d.errorCode === "RUN_ERROR") logger.warn({ error: err instanceof Error ? err.name : "unknown", tenantId, evaluationId: d.evaluationId }, "Evaluation candidate failed");
    }
    d.durationMs = Date.now() - startedAt;
    before += d.costMicros;
    const score = d.scoresByTask.reduce((sum, t) => sum + t.score, 0) / (suite.tasks.length * suite.maxScorePerTask);
    await retryOnce(() => save(row, d.status === "COMPLETED" ? { passed: true, score } : {}));
  }
  await prisma.activityLog.create({ data: { tenantId, actor: userId, action: "bench.evaluation.finish", resource: "bench-evaluation",
    resourceId: rows[0].details.evaluationId, details: { companyId: req.companyId, suite: suite.slug, costMicros: before,
      costEstimated: rows.some(r => r.details.costEstimated),
      candidates: rows.map(r => ({ status: r.details.status, errorCode: r.details.errorCode })) } } });
}

function refusalOf(err: unknown): EvaluationError {
  if (err instanceof Refused) return err.code;
  if (err instanceof TeamModelDenied) return "MODEL_NOT_ALLOWED";
  if (err instanceof UnsupportedReasoningEffortError) return "UNSUPPORTED_EFFORT";
  if (err instanceof ScopeStopError) return "STOPPED";
  if (isRetiredRefusal(err)) return "MODEL_NOT_OFFERED";
  if (err instanceof SpendBlocked) return err.reason.startsWith("budget") ? "BUDGET_SET" : "RUN_ERROR";
  return "RUN_ERROR";
}

/** PostgreSQL JSON refuses NUL and half of a surrogate pair (an emoji cut by the length limit). */
const storable = (text: string) => text.replace(/[\p{Cc}\p{Cs}]/gu, " ");

/**
 * The verdict's score, also as text and from a reply cut off after the whole
 * number. Null when there is none or it is off the scale: another scale is not guessed.
 */
function readScore(value: unknown, raw: string, max: number): number | null {
  // Several scores outside one JSON value: which one is the verdict is unknown.
  if ((raw.match(/"score"/g)?.length ?? 0) > 1) return null;
  const text = typeof value === "number" ? String(value)
    : typeof value === "string" ? value.trim() : raw.match(/^[^{]*\{\s*"score"\s*:\s*"?(\d+(?:\.\d+)?)"?\s*[,}]/)?.[1] ?? "";
  const n = /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
  return n >= 0 && n <= max ? Math.round(n) : null;
}

type Row = { id: string; createdAt: Date; score: number | null; suite: string; details: unknown };
const ROW = { id: true, createdAt: true, score: true, suite: true, details: true } as const;
type Read = { row: Row; details: Details };
const readable = (rows: Row[]): Read[] => rows.flatMap(row => {
  const parsed = detailsSchema.safeParse(row.details);
  return parsed.success ? [{ row, details: parsed.data }] : [];
});

/** Rows of one or more evaluations, newest first, as the person sees them. */
function present(rows: Read[], now: number) {
  const groups = new Map<string, Read[]>();
  for (const r of rows) groups.set(r.details.evaluationId, [...(groups.get(r.details.evaluationId) ?? []), r]);
  return [...groups.values()].map(group => {
    group.sort((a, b) => a.details.index - b.details.index);
    // Candidates run one after another, so a waiting row is alive while any row of its evaluation is.
    const alive = now - Math.max(...group.map(r => Date.parse(r.details.heartbeatAt) || 0)) < EVALUATION_STALE_MS;
    const { evaluationId, judge, maxCostUsd, startedBy } = group[0].details;
    return {
      evaluationId, suite: group[0].row.suite.slice(SUITE_PREFIX.length), judge, maxCostUsd, startedBy,
      startedAt: group[0].row.createdAt.toISOString(),
      costUsd: group.reduce((sum, r) => sum + r.details.costMicros, 0) / 1e6,
      candidates: group.map(({ row, details: d }) => {
        const open = d.status === "PENDING" || d.status === "RUNNING";
        return {
          ...d.candidate, status: open && !alive ? "INTERRUPTED" as const : d.status, errorCode: d.errorCode,
          score: d.status === "COMPLETED" ? row.score : null, tasksDone: d.scoresByTask.length, taskCount: d.taskCount,
          costUsd: d.costMicros / 1e6, costEstimated: d.costEstimated || open, durationMs: d.durationMs,
          selfJudged: d.candidate.provider === d.judge.provider && d.candidate.model === d.judge.model,
          scoresByTask: d.scoresByTask.map(({ taskId, score, judgeNotes }) => ({ taskId, score, judgeNotes })),
        };
      }),
    };
  });
}

export async function readEvaluation(actor: EvaluationActor, evaluationId: string) {
  const rows = readable(await prisma.evalResult.findMany({
    where: { suite: { startsWith: SUITE_PREFIX }, company: memberCompany(actor), details: { path: ["evaluationId"], equals: evaluationId } },
    select: ROW,
  }));
  if (!rows.length) throw new AppError(404, "Evaluation not found");
  return present(rows, Date.now())[0];
}

const PAGE = 200;
const RECENT_ROWS = 60;

/** Every completed row of the suite: the ranking counts all runs, not the newest page. */
async function completedRows(where: Prisma.EvalResultWhereInput): Promise<Read[]> {
  const all: Row[] = [];
  for (let cursor: string | undefined; ;) {
    const page: Row[] = await prisma.evalResult.findMany({
      where: { ...where, passed: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: PAGE, select: ROW,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    all.push(...page);
    if (page.length < PAGE) return readable(all);
    cursor = page[page.length - 1].id;
  }
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

/**
 * Which profile is better: completed runs of this company, grouped by judge.
 * Only runs measured with today's questions and scoring rules are ranked; runs
 * with another rubric are counted in `olderRuns`, never mixed in.
 */
export async function evaluationOverview(actor: EvaluationActor, companyId: string, slug: string) {
  const suite = suiteOf(slug);
  await requireMemberCompany(companyId, actor);
  const where = { companyId, company: memberCompany(actor), suite: SUITE_PREFIX + slug };
  const completed = (await completedRows(where)).map(({ row, details: d }) => ({ d, run: {
    id: row.id, provider: d.candidate.provider, model: d.candidate.model, scoresByTask: d.scoresByTask, scoreNormalised: row.score ?? 0,
    costUsd: d.costMicros / 1e6, durationMs: d.durationMs, ranAt: row.createdAt, rubricHash: d.rubricHash,
  } satisfies BenchHistoryRun }));

  const judges = new Map<string, Map<string, typeof completed>>();
  let olderRuns = 0;
  for (const item of completed) {
    const key = comparableKey(item.run, suite.maxScorePerTask);
    if (!key || item.d.rubricHash !== suite.rubricHash) { olderRuns++; continue; }
    const judge = `${item.d.judge.provider}/${item.d.judge.model}`;
    const profiles = judges.get(judge) ?? new Map<string, typeof completed>();
    judges.set(judge, profiles.set(key, [...(profiles.get(key) ?? []), item]));
  }
  const ranking = [...judges].map(([judge, profiles]) => ({
    judge,
    // Best first: score, then lower cost, then faster.
    profiles: [...profiles.values()].map(items => ({
      ...items[0].d.candidate, runs: items.length, scoreMean: mean(items.map(i => i.run.scoreNormalised)),
      costUsdMean: mean(items.map(i => i.run.costUsd)), costEstimated: items.some(i => i.d.costEstimated),
      durationMsMean: mean(items.map(i => i.run.durationMs)), lastRunAt: items[0].run.ranAt.toISOString(),
      lastChange: historySeries(items.slice(0, 2).map(i => i.run), suite.maxScorePerTask)[0].previous?.scoreDelta ?? null,
      selfJudged: judge === `${items[0].run.provider}/${items[0].run.model}`,
    })).sort((a, b) => b.scoreMean - a.scoreMean || a.costUsdMean - b.costUsdMean || a.durationMsMean - b.durationMsMean),
  }));
  const recent = await prisma.evalResult.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: RECENT_ROWS, select: ROW });
  return { suite: slug, ranking, olderRuns, recent: present(readable(recent), Date.now()).slice(0, RECENT_ROWS / 3) };
}
