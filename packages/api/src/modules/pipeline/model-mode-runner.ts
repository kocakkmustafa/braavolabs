/**
 * BRA-P0-06a-2 dilim 3 — model kiplerinin (DIRECT/CASCADE/COMPARE) pipeline ajan adımı
 * çalışma zamanı davranışı.
 *
 *  - DIRECT  = seçilen tek model (bugünkü davranış).
 *  - CASCADE = ucuz modelle başla; güven düşükse VE yan etki yoksa güçlü modele (agent.model) geç.
 *  - COMPARE = 2–3 model aynı işi ardışık yapar; en yüksek güvenli sonuç seçilir.
 *
 * Güvenlik gerekçesi (CLAUDE.md kural #3 — para/yan etki): araç çağrısı yapılmış bir deneme
 * tekrarlanamaz. CASCADE araç kullanıldıysa yükseltmez; COMPARE yalnız araçsız ajanda çalışır.
 *
 * `runLoop` enjekte edilir (üretimde runAgentLoop; testte sahte). modeDetail küçük ve JSON-güvenlidir:
 * yalnız model adları, sayılar, nedenler (prompt/istek içeriği/sır YOK).
 */
import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  isCompareConfigValid,
  normalizeModelModeConfig,
  resolveEffectiveModelMode,
  type ModelMode,
  type ModelModeConfig,
} from "@ai-company-os/core";
import type { AgentLoopResult, runAgentLoop } from "../agent/claude";
import { keepAnswer } from "./stopped-answer";
import { triedBefore } from "../spend-cap/refusal-reason";
import { keepEarlier, resultOfEarlier, type EarlierAnswer, type EarlierModels } from "./earlier-models";
import { computeHeuristicConfidence } from "../research/cascade.service";
import { parseAutoSelectionEnabled, parseCompanyModelMode } from "../company/model-mode-settings";
import { PROVIDER_MODELS, LOCAL_PROVIDERS, isModelCompatibleWithProvider, type AIProviderType } from "../../services/ai-client";
import { deriveTier } from "../../lib/routing";
import { priceForModel } from "../../lib/modelPricing";

/** Ek denemenin başlayabilmesi için koşu bütçesinin en az bu oranı kalmış olmalı (tur sonu denetimi → taşma payı). */
const MIN_ATTEMPT_BUDGET_FRACTION = 0.05;

const answerOf = (run: AgentLoopResult, asked: string) => ({ text: run.finalContent ?? "", provider: clip(run.provider), model: clip(run.model ?? asked) });
/** An answer that is paid for goes along with the error that ends the step. Under the spend limits also with their refusal. */
const handOver = (err: unknown, earlier: AgentLoopResult, asked: string) => keepAnswer(err, answerOf(earlier, asked), process.env.PROVIDER_SPEND_CAP === "true");

/** Nothing is left under the agent's own limit, and there is no answer that could be the result: a loop with an empty budget would end with no text at all. */
export const STEP_LIMIT_USED = "The spending limit of this step is used up. The next model was not asked.";
/** Said by a step that ends with the first answer although the further model had begun. */
const BEGUN_LEFT = "A further model had begun as well, but the spending limit of this step is used up, so this is the answer of the model before it. What that model already did stays done.";

type LoopParams = Parameters<typeof runAgentLoop>[0];
export type ModeLoopParams = Omit<LoopParams, "model">;
export type RunLoopFn = (params: LoopParams) => Promise<AgentLoopResult>;

export interface ModeRunnerAgent {
  model: string | null | undefined;
  tools: unknown;
  modelMode?: unknown;
  modelModeConfig?: unknown;
}

export interface RunStepWithModelModeOptions {
  agent: ModeRunnerAgent;
  /** Company.config (ham Json). */
  companyConfig: unknown;
  loopParams: ModeLoopParams;
  runLoop: RunLoopFn;
  /**
   * Koşunun TOPLAM bütçesi (USD) — adımın harcamalarıyla azalan "kalan" değil; denemelere verilen
   * budgetUsd = min(runBudgetUsd - harcanan, budgetUsdCap - harcanan) bu değerden türetilir.
   */
  runBudgetUsd: number;
  /**
   * BRA-227: bu adımın bu çağrıdan ÖNCE harcadığı tutar (sürdürülen adımın duraklayan ayağı/ayakları). `runBudgetUsd` ve
   * `budgetUsdCap` karşısında, ucuz denemenin harcamasıyla birlikte "harcanan"a sayılır; güçlü deneme yalnız kalanı alır.
   */
  priorSpentUsd?: number;
  /** The step goes on after a pause: the answers its checkpoint carries. They belong to the legs in `priorSpentUsd`. */
  earlier?: EarlierModels | null;
  /** true ise kip DIRECT'e zorlanır (takeover: aiConfigOverride/resumeMessages). */
  forceDirectReason?: string;
}

export interface ModelModeRunResult {
  result: AgentLoopResult;
  /** Fiilen uygulanan kip. */
  modelMode: ModelMode;
  modeDetail: Record<string, unknown>;
  /** What the reader of the step has to know beside the answer. */
  note?: string;
}

/** `reason`: why no further model is begun. `ofRun`: what is left of the run is the limit, not the agent's own cap. */
type Allowance = { usd: number; ofRun?: boolean; reason?: "budget" | "budget_cap" };

interface Candidate {
  model: string;
  provider: string | null;
  actualModel: string | null;
  actualProvider: string | null;
  costUsd: number;
  confidence: number | null;
  selected: boolean;
  skipped?: string;
  run?: AgentLoopResult;
}

const candidate = (model: string, run: AgentLoopResult, costUsd: number): Candidate => ({
  model: clip(model) as string, provider: clip(run.provider), actualModel: clip(run.model), actualProvider: clip(run.provider),
  costUsd, confidence: confidenceOf(run), selected: false, run,
});

/** The candidate with the highest confidence; of two with the same one, the earlier. */
function bestOf(candidates: Candidate[]) {
  let best: Candidate & { run: AgentLoopResult } | undefined;
  for (const c of candidates) {
    if (c.run && c.confidence !== null && (!best || c.confidence > best.confidence!)) best = c as Candidate & { run: AgentLoopResult };
  }
  return best;
}

/** Also of the models that are not compared any more: an answer that is paid for goes along with the error that ends the step. */
const bestBefore = (before: readonly EarlierAnswer[]) => bestOf(before.map((a) => candidate(a.asked, resultOfEarlier(a), a.costUsd)));

/** modeDetail model adı alanları: ≤200 karakter, string değilse null. */
function clip(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v.slice(0, 200) : null;
}

function usedTools(r: AgentLoopResult): boolean {
  return (r.totalToolCalls ?? 0) > 0 || r.turns.some((t) => t.toolCalls.length > 0);
}

function confidenceOf(r: AgentLoopResult): number {
  return computeHeuristicConfidence(r.finalContent ?? "", r.turns[r.turns.length - 1]?.stopReason);
}

function blended(model: string): number | null {
  const p = priceForModel(model);
  return p ? p.inputPerM + p.outputPerM * 3 : null;
}

/**
 * Ucuz model türetme: agent.model'in sağlayıcı kataloğundan, ondan KESİN daha ucuz,
 * fiyatı bilinen, tier "cheap"/"local" olan en ucuz model. Bulunamazsa null.
 */
export function deriveCheapModel(strongModel: string | null | undefined): string | null {
  if (!strongModel) return null;
  const strongPrice = blended(strongModel);
  if (strongPrice === null) return null;
  const provider = (Object.keys(PROVIDER_MODELS) as AIProviderType[]).find(
    (p) => !LOCAL_PROVIDERS.has(p) && isModelCompatibleWithProvider(p, strongModel),
  );
  if (!provider) return null;
  let best: { model: string; price: number } | null = null;
  for (const m of PROVIDER_MODELS[provider]) {
    const price = blended(m);
    if (price === null || price >= strongPrice) continue;
    const tier = deriveTier(m);
    if (tier !== "cheap" && tier !== "local") continue;
    if (!best || price < best.price) best = { model: m, price };
  }
  return best?.model ?? null;
}

export async function runStepWithModelMode(opts: RunStepWithModelModeOptions): Promise<ModelModeRunResult> {
  const { agent, loopParams, runLoop, runBudgetUsd } = opts;
  const config = normalizeModelModeConfig(agent.modelModeConfig);
  const effective = resolveEffectiveModelMode({
    agentMode: agent.modelMode,
    companyMode: parseCompanyModelMode(opts.companyConfig),
    autoSelectionEnabled: parseAutoSelectionEnabled(opts.companyConfig),
  });
  const base = { requested: effective.mode, source: effective.source };
  const strongModel = agent.model ?? undefined;

  const direct = async (extra: Record<string, unknown>): Promise<ModelModeRunResult> => {
    const result = await runLoop({ ...loopParams, model: strongModel });
    return { result, modelMode: "DIRECT", modeDetail: { ...base, effective: "DIRECT", ...extra } };
  };

  if (opts.forceDirectReason) return direct({ fallback: opts.forceDirectReason });
  if (effective.mode === "DIRECT") return direct({});

  // MAL-01: with no customer task budget (+Infinity) the first leg would run uncapped; the agent's own
  // budgetUsdCap still bounds it (a finite run budget keeps the previous first-leg behaviour).
  const prior = Math.max(0, opts.priorSpentUsd ?? 0);
  const firstLeg: Partial<ModeLoopParams> = !Number.isFinite(loopParams.budgetUsd ?? Infinity) && config.budgetUsdCap !== undefined
    ? { budgetUsd: Math.max(0, config.budgetUsdCap - prior) } : {};

  if (effective.mode === "CASCADE") return runCascade();
  return runCompare();

  /** The best of the answers from before the pause goes along; a retry of the run starts the step anew. */
  function limitUsed(before: readonly EarlierAnswer[] = []): Error {
    const best = bestBefore(before);
    const err = triedBefore(new Error(STEP_LIMIT_USED));
    return best ? keepAnswer(err, answerOf(best.run, best.model), true) : err;
  }

  /** Sonraki denemeye verilebilecek bütçe: min(koşu kalanı, cap - harcanan). <=0 ise deneme atlanır. */
  function allowance(legSpent: number): Allowance {
    const spent = legSpent + prior;
    // The first loop already received a share net of previous steps, paused legs and replay.
    const remaining = Math.min(runBudgetUsd - spent, (loopParams.budgetUsd ?? Infinity) - legSpent);
    const capLeft = config.budgetUsdCap !== undefined ? config.budgetUsdCap - spent : Infinity;
    // Döngü bütçeyi tur SONUNDA denetler: çok küçük kalanla başlayan deneme yine de en az bir tam tur
    // harcar (kural #8: >%20 aşım). Bu yüzden koşu bütçesinin %5'inin altı "yetersiz" sayılır.
    // No customer task budget (+Infinity, MAL-01): no fraction floor.
    const floor = Number.isFinite(runBudgetUsd) ? runBudgetUsd * MIN_ATTEMPT_BUDGET_FRACTION : 0;
    const left = { usd: Math.min(remaining, capLeft), ofRun: remaining <= capLeft };
    if (capLeft <= 0 || capLeft < floor) return { ...left, reason: "budget_cap" };
    if (remaining <= 0 || remaining < floor) return { ...left, reason: "budget" };
    return left;
  }

  /** What a further model of the same step gets: what is left, and the turn it begins with (none without the spend limits, nothing counts turns then). */
  function goesOn(earlier: AgentLoopResult, allow: Allowance, kept: EarlierModels, legSpent: number): Partial<ModeLoopParams> {
    const gov = loopParams.govContext;
    return {
      budgetUsd: allow.usd,
      // An answer from before a pause names none: the loop asks the checkpoint then.
      ...(earlier.nextStepTurn === undefined ? {} : { stepTurn: earlier.nextStepTurn }),
      ...(gov ? { govContext: { ...gov, onCheckpoint: withEarlier(kept, prior + legSpent),
        // A refusal names the limit of the run only where nothing narrower is the limit.
        ...(gov.runLimit && allow.ofRun ? { runLimit: { ...gov.runLimit, stepUsd: allow.usd } } : {}) } } : {}),
    };
  }

  /** Every checkpoint of a further model carries the answers before it, and whether that model has begun. */
  function withEarlier(kept: EarlierModels, stepUsd: number): NonNullable<NonNullable<ModeLoopParams["govContext"]>["onCheckpoint"]> {
    const startedWith = new Set(loopParams.resumeMessages ?? []);
    let begun = kept.begun !== undefined;
    return (checkpoint) => {
      begun ||= checkpoint.messages.some((m) => m.role === "assistant" && !startedWith.has(m));
      return { ...checkpoint, earlierModels: { mode: kept.mode, answers: kept.answers,
        ...(begun ? { begun: kept.begun ?? { stepUsd } } : {}) } };
    };
  }

  async function runCascade(): Promise<ModelModeRunResult> {
    const before = opts.earlier?.mode === "CASCADE" ? opts.earlier : undefined;
    const answered = before?.answers[0];
    const cheapModel = answered?.asked ?? config.cheapModel ?? deriveCheapModel(agent.model);
    if (!cheapModel) return direct({ fallback: "no_cheap_model" });
    const threshold = config.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
    if (!answered && firstLeg.budgetUsd === 0) throw limitUsed();
    const cheap = answered ? resultOfEarlier(answered) : await runLoop({ ...loopParams, ...firstLeg, model: cheapModel });
    // No answer is kept yet: what the step spent before the pause was the first model's. With answers of another mode it was theirs.
    const cheapCostUsd = answered?.costUsd ?? (opts.earlier ? 0 : prior) + cheap.totalCostUsd;
    const confidence = confidenceOf(cheap);
    const cheapAttempt = {
      role: "cheap",
      model: clip(cheapModel),
      actualModel: clip(cheap.model),
      actualProvider: clip(cheap.provider),
      costUsd: cheapCostUsd,
      confidence,
    };
    const detail: Record<string, unknown> = {
      ...base,
      effective: "CASCADE",
      cheapModel: clip(cheapModel),
      cheapModelDerived: !config.cheapModel,
      strongModel: clip(strongModel),
      threshold,
      confidence,
      cheapCostUsd,
    };
    // A derived cheap model is nobody's choice: name the agent's own, if that one is not listed and did not work either.
    const { unknownModel, ...known } = cheap;
    const named = !unknownModel || config.cheapModel ? cheap
      : strongModel && cheap.provider && strongModel !== cheap.model && !isModelCompatibleWithProvider(cheap.provider, strongModel)
        ? { ...known, unknownModel: strongModel } : known;
    const stay = (escalation: string): ModelModeRunResult => ({
      result: named,
      modelMode: "CASCADE",
      modeDetail: { ...detail, escalated: false, escalation, attempts: [cheapAttempt] },
    });

    // The further model has begun before the pause: that choice stands, its work is not thrown away for the first answer.
    const begun = before?.begun;
    if (!begun && confidence >= threshold) return stay("not_needed");
    if (usedTools(cheap)) return stay("skipped_tools_used");
    // Sağlayıcı istenen ucuz modeli sessizce başka modele çevirdiyse ucuz/güçlü ayrımı anlamsız.
    if (cheap.model && cheap.model !== cheapModel) return stay("skipped_provider_mismatch");
    const allow = allowance(cheap.totalCostUsd);
    const begunCostUsd = begun ? Math.max(0, prior - begun.stepUsd) : 0;
    if (allow.reason && !(begun && allow.usd > 0)) {
      const stayed = stay(allow.reason === "budget_cap" ? "skipped_budget_cap" : "skipped_budget");
      if (!begun) return stayed;
      return { ...stayed, note: BEGUN_LEFT, modeDetail: { ...stayed.modeDetail, escalated: true, strongCostUsd: begunCostUsd,
        attempts: [cheapAttempt, { role: "strong", model: clip(strongModel), actualModel: null, actualProvider: null, costUsd: begunCostUsd, confidence: null }] } };
    }

    const kept: EarlierModels = before ?? { mode: "CASCADE", answers: [keepEarlier(cheapModel, cheap, cheapCostUsd)] };
    const strong = await runLoop({ ...loopParams, ...goesOn(cheap, allow, kept, cheap.totalCostUsd), model: strongModel }).catch((err: unknown) => {
      // The first answer is paid for: a Stop, a fault or a refusal at the second model must not lose it.
      throw handOver(err, cheap, cheapModel);
    });
    const strongCostUsd = begunCostUsd + strong.totalCostUsd;
    const merged: AgentLoopResult = {
      ...strong,
      totalCostUsd: cheap.totalCostUsd + strong.totalCostUsd,
      totalInputTokens: cheap.totalInputTokens + strong.totalInputTokens,
      totalOutputTokens: cheap.totalOutputTokens + strong.totalOutputTokens,
      totalToolCalls: (cheap.totalToolCalls ?? 0) + (strong.totalToolCalls ?? 0),
    };
    return {
      result: merged,
      modelMode: "CASCADE",
      modeDetail: {
        ...detail,
        escalated: true,
        escalation: "low_confidence",
        strongCostUsd,
        attempts: [
          cheapAttempt,
          {
            role: "strong",
            model: clip(strongModel),
            actualModel: clip(strong.model),
            actualProvider: clip(strong.provider),
            costUsd: strongCostUsd,
            confidence: confidenceOf(strong),
          },
        ],
      },
    };
  }

  async function runCompare(): Promise<ModelModeRunResult> {
    if (!isCompareConfigValid(config)) return direct({ fallback: "compare_needs_2_3_models" });
    const tools = Array.isArray(agent.tools) ? agent.tools : [];
    if (tools.length > 0) return direct({ fallback: "compare_requires_toolless_agent" });

    const models = config.compareModels as string[];
    // Araçsız çalışır: toolNames boş, connector araçları (extraTools) da verilmez.
    const { extraTools: _drop, ...toolless } = loopParams;
    void _drop;
    const candidates: Candidate[] = [];
    const before = opts.earlier?.mode === "COMPARE" ? opts.earlier.answers : [];
    const keptFor = (model: string) => before.find((a) => a.asked === model);
    // All of them go along, also one that is not compared any more: it stands for a call of this step.
    const answers: EarlierAnswer[] = [...before];
    let spent = 0;
    let last = before.length > 0 ? resultOfEarlier(before[before.length - 1]!) : undefined;
    for (const model of models) {
      const answered = keptFor(model);
      if (answered) {
        candidates.push(candidate(model, resultOfEarlier(answered), answered.costUsd));
        continue;
      }
      let leg = firstLeg;
      if (last) {
        const allow = allowance(spent);
        // As long as there is no answer to choose, the first one is asked with a small rest too.
        if (allow.reason && (bestOf(candidates) || models.some(keptFor))) {
          candidates.push({ model: clip(model) as string, provider: null, actualModel: null, actualProvider: null, costUsd: 0, confidence: null, selected: false, skipped: allow.reason });
          continue;
        }
        if (allow.usd <= 0) throw limitUsed(before);
        leg = goesOn(last, allow, { mode: "COMPARE", answers: [...answers] }, spent);
      } else if (firstLeg.budgetUsd === 0) throw limitUsed();
      const run: AgentLoopResult = await runLoop({ ...toolless, ...leg, toolNames: [], model })
        .catch((err: unknown) => {
          const best = bestOf(candidates) ?? bestBefore(before);
          throw best ? handOver(err, best.run, best.model) : err;
        });
      last = run;
      answers.push(keepEarlier(model, run));
      spent += run.totalCostUsd;
      candidates.push(candidate(model, run, run.totalCostUsd));
    }

    // İlk aday her zaman çalışır ya da yanıtı saklıdır; sonuç tanımsız olamaz.
    const chosen = bestOf(candidates)!;
    chosen.selected = true;
    const result: AgentLoopResult = {
      ...chosen.run,
      totalCostUsd: candidates.reduce((s, c) => s + (c.run?.totalCostUsd ?? 0), 0),
      totalInputTokens: candidates.reduce((s, c) => s + (c.run?.totalInputTokens ?? 0), 0),
      totalOutputTokens: candidates.reduce((s, c) => s + (c.run?.totalOutputTokens ?? 0), 0),
      totalToolCalls: 0,
    };
    const actuals = candidates.filter((c) => c.run).map((c) => c.actualModel);
    const sameModel = actuals.length >= 2 && actuals.every((m) => m !== null && m === actuals[0]);
    return {
      result,
      modelMode: "COMPARE",
      modeDetail: {
        ...base,
        effective: "COMPARE",
        budgetUsdCap: config.budgetUsdCap ?? null,
        ...(sameModel ? { warning: "candidates_resolved_to_same_model" } : {}),
        candidates: candidates.map(({ run: _r, ...c }) => {
          void _r;
          return c;
        }),
      },
    };
  }
}

export type { ModelModeConfig };
