/**
 * Approximate model pricing + pipeline cost estimation.
 *
 * ⚠️ THESE ARE ESTIMATES. Public list prices change often and actual
 * spend depends on real token counts, caching, and provider tiers. The
 * UI MUST label any number derived from here as an estimate (a range,
 * "typical token use") — never present it as the exact cost. The run's
 * live `costUsd` (metered from real usage) is the source of truth.
 *
 * Prices are USD per 1,000,000 tokens, captured ~2026-06. The price of
 * a local or custom endpoint is unknown here: its operator, hosting and
 * hardware costs cannot be inferred from the provider identifier.
 */

import type { AIProviderType } from "../services/ai-client";

/** USD per 1M tokens, split input / output. */
export interface ModelPrice {
  inputPerM: number;
  outputPerM: number;
}

/**
 * Per-model price map. Keys are matched case-insensitively against the
 * configured model id with a "starts-with" fallback so dated variants
 * (e.g. `claude-sonnet-4-5-20250929`) resolve to the `claude-sonnet-4`
 * entry and unknown ids to their family entry.
 */
export const MODEL_PRICES: Record<string, ModelPrice> = {
  // ── Anthropic ── (base rates from platform.claude.com/docs/en/about-claude/pricing, 2026-11-01)
  "claude-opus-5-5": { inputPerM: 4, outputPerM: 20 },
  "claude-opus-5": { inputPerM: 5, outputPerM: 25 },
  "claude-opus-4-8": { inputPerM: 5, outputPerM: 25 },
  "claude-opus-4-7": { inputPerM: 5, outputPerM: 25 },
  "claude-opus-4-6": { inputPerM: 5, outputPerM: 25 },
  "claude-opus-4-5": { inputPerM: 5, outputPerM: 25 },
  "claude-opus-4": { inputPerM: 15, outputPerM: 75 },
  "claude-sonnet-5-5": { inputPerM: 2, outputPerM: 10 },
  "claude-sonnet-5": { inputPerM: 2, outputPerM: 10 },
  "claude-sonnet-4": { inputPerM: 3, outputPerM: 15 },
  // Haiku 5.5 is $0.50 / $2.50 above 100K prompt tokens; estimates use the base tier.
  "claude-haiku-5-5": { inputPerM: 0.1, outputPerM: 0.5 },
  "claude-haiku-4-5": { inputPerM: 1, outputPerM: 5 },
  // Unknown future/legacy ids in a family estimate high rather than low.
  "claude-opus": { inputPerM: 15, outputPerM: 75 },
  "claude-sonnet": { inputPerM: 3, outputPerM: 15 },
  "claude-haiku": { inputPerM: 1, outputPerM: 5 },
  // ── OpenAI ── (developers.openai.com pricing, 2026-12-25; prompts above 272K tokens cost more, see route-policy.ts)
  "gpt-6-sol": { inputPerM: 2, outputPerM: 10 },
  "gpt-6-luna": { inputPerM: 0.1, outputPerM: 0.5 },
  // Models that are no longer offered (lib/retired-models.ts) keep their last price here and below: old runs need it.
  "gpt-4o-mini": { inputPerM: 0.15, outputPerM: 0.6 },
  // The only snapshot of the alias, which is what the API names in its answers (model page read 2026-12-23).
  "gpt-4o-mini-2024-07-18": { inputPerM: 0.15, outputPerM: 0.6 },
  "gpt-4o": { inputPerM: 2.5, outputPerM: 10 },
  "gpt-4-turbo": { inputPerM: 10, outputPerM: 30 },
  o1: { inputPerM: 15, outputPerM: 60 },
  "o1-mini": { inputPerM: 1.1, outputPerM: 4.4 },
  // ── Google Gemini ── (ai.google.dev pricing, 2026-12-25)
  "gemini-3.5-flash-lite": { inputPerM: 0.3, outputPerM: 2.5 },
  "gemini-helium": { inputPerM: 1.5, outputPerM: 7.5 },
  "gemini-4-neon": { inputPerM: 3, outputPerM: 15 },
  "gemini-1.5-pro": { inputPerM: 1.25, outputPerM: 5 },
  "gemini-1.5-flash": { inputPerM: 0.075, outputPerM: 0.3 },
  "gemini-pro": { inputPerM: 1.25, outputPerM: 5 },
  "gemini-flash": { inputPerM: 0.075, outputPerM: 0.3 },
  // ── Mistral ── (model cards on docs.mistral.ai, 2026-12-25)
  "mistral-large-4-0": { inputPerM: 0.7, outputPerM: 2.1 },
  "mistral-small-latest": { inputPerM: 0.15, outputPerM: 0.6 },
  "mistral-large": { inputPerM: 2, outputPerM: 6 },
  "mistral-medium": { inputPerM: 0.4, outputPerM: 2 },
  "mistral-small": { inputPerM: 0.1, outputPerM: 0.3 },
  // ── Groq ── (console.groq.com/docs/models, 2026-12-25)
  "openai/gpt-oss-120b": { inputPerM: 0.33, outputPerM: 0.71 },
  "openai/gpt-oss-20b": { inputPerM: 0.17, outputPerM: 0.36 },
  "llama-3.3-70b": { inputPerM: 0.59, outputPerM: 0.79 },
  "llama-3.1-70b": { inputPerM: 0.59, outputPerM: 0.79 },
  "llama-3.1-8b": { inputPerM: 0.05, outputPerM: 0.08 },
  "llama-3.2-3b": { inputPerM: 0.05, outputPerM: 0.08 },
  "mixtral-8x7b": { inputPerM: 0.24, outputPerM: 0.24 },
  // ── OpenRouter ── (model pages, 2026-12-25)
  "openai/gpt-6-sol": { inputPerM: 2, outputPerM: 10 },
  "openai/gpt-6-luna": { inputPerM: 0.1, outputPerM: 0.5 },
  "anthropic/claude-sonnet-5.5": { inputPerM: 2, outputPerM: 10 },
  "google/gemini-3.5-flash-lite": { inputPerM: 0.3, outputPerM: 2.5 },
  // ── DeepSeek / Kimi / Qwen ── (own pricing pages, 2026-12-25; DeepSeek at its peak-hour rate, Qwen for Singapore)
  "deepseek-flash": { inputPerM: 0.3, outputPerM: 1.2 },
  "deepseek-v4-pro": { inputPerM: 1.32, outputPerM: 3.96 },
  "kimi-k3.1-pro": { inputPerM: 2, outputPerM: 10 },
  "kimi-k3": { inputPerM: 3, outputPerM: 15 },
  "qwen4-max": { inputPerM: 1.5, outputPerM: 4.5 },
  "qwen3.8-max": { inputPerM: 2, outputPerM: 6 },
  "qwen3.8-flash": { inputPerM: 0.15, outputPerM: 0.47 },
  "deepseek-chat": { inputPerM: 0.27, outputPerM: 1.1 },
  "deepseek-reasoner": { inputPerM: 0.55, outputPerM: 2.19 },
  "moonshot-v1": { inputPerM: 1.2, outputPerM: 1.2 },
  "qwen-max": { inputPerM: 1.6, outputPerM: 6.4 },
  "qwen-plus": { inputPerM: 0.4, outputPerM: 1.2 },
  // ── Cerebras (free tier ~1M tok/day; paid rate below for cost accounting) ──
  "gpt-oss-120b": { inputPerM: 0.35, outputPerM: 0.75 },
  // ── Zhipu GLM (Flash tiers permanently free = $0; GLM-4.7/4.6 paid) ──
  "glm-4.7-flash": { inputPerM: 0, outputPerM: 0 },
  "glm-4.5-flash": { inputPerM: 0, outputPerM: 0 },
  "glm-4.6v-flash": { inputPerM: 0, outputPerM: 0 },
  "glm-4.7": { inputPerM: 0.6, outputPerM: 2.2 },
  "glm-4.6": { inputPerM: 0.6, outputPerM: 2.2 },
};

/**
 * Endpoint names do not establish their actual pricing. In particular a
 * CUSTOM endpoint can be a paid remote service, even for a known model ID.
 */
export const UNPRICED_ENDPOINT_PROVIDERS: ReadonlySet<AIProviderType> = new Set([
  "OLLAMA",
  "LMSTUDIO",
  "CUSTOM",
]);

/** Legacy runtime accounting classification. Its consumers still use numeric
 * usage estimates; this compatibility alias does not establish operator cost.
 * Pre-run presentation must use the unknown-price flags below instead.
 */
export const FREE_PROVIDERS = UNPRICED_ENDPOINT_PROVIDERS;

/**
 * Baseline token assumptions per step. A typical agent turn reads a
 * system prompt + a little context (~1.5k in) and writes a short
 * reasoning + tool call (~0.8k out). These are deliberately modest and
 * exist only to produce a ballpark range, not a precise figure.
 */
export const BASELINE_INPUT_TOKENS_PER_STEP = 1500;
export const BASELINE_OUTPUT_TOKENS_PER_STEP = 800;

/** Range multipliers — convey uncertainty rather than a false-precise point. */
export const LOW_MULTIPLIER = 0.6;
export const HIGH_MULTIPLIER = 1.8;

/**
 * Look up the price for a model id. Tries an exact (lowercased) match,
 * then a prefix match against the family keys (so `claude-sonnet-4-...`
 * → `claude-sonnet`). Returns null when the model is unknown.
 */
export function priceForModel(model: string): ModelPrice | null {
  if (!model) return null;
  const key = model.toLowerCase().trim();
  if (MODEL_PRICES[key]) return MODEL_PRICES[key];
  // Longest-prefix-first so "gpt-4o-mini" wins over "gpt-4o".
  const families = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length);
  for (const fam of families) {
    if (key.startsWith(fam)) return MODEL_PRICES[fam];
  }
  return null;
}

export interface PipelineCostEstimate {
  stepCount: number;
  provider: AIProviderType;
  model: string;
  /** Low end of the range, USD. */
  lowUsd: number;
  /** High end of the range, USD. */
  highUsd: number;
  /** Midpoint per-step cost, USD (for the "× steps" math the UI shows). */
  perStepUsd: number;
  /** True when this model/endpoint price is unknown; zero values are placeholders. */
  unknownModel: boolean;
  /** A positive free-pricing assertion; endpoint type alone never establishes it. */
  isFree: boolean;
}

/**
 * Estimate the USD cost of running a pipeline with `stepCount` steps on
 * the given provider/model. Returns a {low, high} range derived from a
 * baseline per-step token assumption. Unpriced endpoints use the existing
 * unknownModel flag; their zero placeholders must not be displayed as free.
 *
 * The result is intentionally approximate — see the file header.
 */
export function estimatePipelineCostUsd(
  stepCount: number,
  provider: AIProviderType,
  model: string,
): PipelineCostEstimate {
  // At least one step's worth of work even for an empty/hierarchical
  // pipeline (the manager turn still costs something).
  const steps = Math.max(1, Math.floor(stepCount) || 0);

  if (UNPRICED_ENDPOINT_PROVIDERS.has(provider)) {
    return {
      stepCount: steps,
      provider,
      model,
      lowUsd: 0,
      highUsd: 0,
      perStepUsd: 0,
      unknownModel: true,
      isFree: false,
    };
  }

  const price = priceForModel(model);
  if (!price) {
    return {
      stepCount: steps,
      provider,
      model,
      lowUsd: 0,
      highUsd: 0,
      perStepUsd: 0,
      unknownModel: true,
      isFree: false,
    };
  }

  const inputCostPerStep = (BASELINE_INPUT_TOKENS_PER_STEP / 1_000_000) * price.inputPerM;
  const outputCostPerStep = (BASELINE_OUTPUT_TOKENS_PER_STEP / 1_000_000) * price.outputPerM;
  const perStepUsd = inputCostPerStep + outputCostPerStep;

  const midpoint = perStepUsd * steps;
  return {
    stepCount: steps,
    provider,
    model,
    lowUsd: round6(midpoint * LOW_MULTIPLIER),
    highUsd: round6(midpoint * HIGH_MULTIPLIER),
    perStepUsd: round6(perStepUsd),
    unknownModel: false,
    isFree: false,
  };
}

/** Round to 6 decimals (matches the DB Decimal(10,6) precision for costs). */
function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

// Only public catalog identifiers, exact or dated, are safe to expose. Pricing's fuzzy
// matching would also accept arbitrary suffixes from a provider or proxy.
export function reportedModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Claude also answers with the dated form of a catalog name ("claude-sonnet-4-20250514"), as route-policy.ts prices it.
  return Object.prototype.hasOwnProperty.call(MODEL_PRICES, value.replace(/^(claude-.+)-20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, "$1")) ? value : undefined;
}

/** The provider named an answering model that is neither the requested one nor in the catalog. Its name is not passed on. */
export const answeredUnlisted = (value: unknown, requested: string): boolean =>
  typeof value === "string" && value !== "" && value !== requested && reportedModel(value) === undefined;
