/**
 * Token estimates only. Never authorize dispatch from a preview. Missing prices
 * or invalid usage suppress the total, including a missing synthesis price.
 * Consumers need separate server bounds and consent before a paid action.
 */

import { MODEL_PRICES, priceForModel } from "./modelPricing";

/** USD per 1M input / output tokens, or null/undefined when pricing is unknown. */
export type Pricer = (modelId: string) => { inputPerM: number; outputPerM: number } | null | undefined;

export interface CostEstimate {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  usd: number | null;
  status: "estimated" | "free" | "unknown";
  /** A list-price estimate never establishes an enforceable provider ceiling. */
  upperBoundUsd: null;
  /** Only explicit zero input AND output token rates qualify. */
  free: boolean;
}

const validTokens = (n: number) => Number.isSafeInteger(n) && n >= 0;
const displayable = (micros: number) => validTokens(micros) && Math.round((micros / 1e6) * 1e6) === micros;
const validRate = (n: number) => Number.isFinite(n) && n >= 0;

export function estimateCall(modelId: string, inputTokens: number, outputTokens: number, pricer: Pricer = priceForModel): CostEstimate {
  const base = { modelId, inputTokens, outputTokens, upperBoundUsd: null };
  const unknown = { ...base, status: "unknown", free: false, usd: null } as const;
  if (typeof modelId !== "string" || !modelId.trim() || !validTokens(inputTokens) || !validTokens(outputTokens)) return unknown;
  try {
    const price = pricer(modelId);
    if (!price || !validRate(price.inputPerM) || !validRate(price.outputPerM)) return unknown;
    const free = price.inputPerM === 0 && price.outputPerM === 0;
    // A family-prefix match alone cannot establish zero pricing for a new variant.
    if (free && pricer === priceForModel && !Object.hasOwn(MODEL_PRICES, modelId.trim().toLowerCase())) return unknown;
    const raw = inputTokens * price.inputPerM + outputTokens * price.outputPerM;
    // Keep the existing micro-USD display precision, never display a positive estimate as zero.
    const micros = raw > 0 ? Math.max(1, Math.round(raw)) : 0;
    if (!displayable(micros)) return unknown;
    return { ...base, usd: micros / 1e6, free, status: free ? "free" : "estimated" };
  } catch {
    return unknown;
  }
}

export interface FanoutEstimate {
  perModel: CostEstimate[];
  /** Optional single synthesis pass over the combined answers (ask-all merge). */
  synthesizer?: CostEstimate;
  totalUsd: number | null;
  status: CostEstimate["status"];
  upperBoundUsd: null;
  modelCount: number;
  /** true if any leg may cost money, including unknown pricing — drives the "this costs money" warning. */
  anyPaid: boolean;
}

/**
 * Ask-all preview: fan the same prompt out to each model, then (optionally) one
 * synthesis pass on the synthesizer model reading the combined answers. Lets the
 * UI show a total + per-model breakdown before the user opts into the fan-out.
 */
export function estimateFanout(
  modelIds: string[],
  inputTokens: number,
  outputTokens: number,
  opts: {
    synthesizerId?: string;
    synthesisInputTokens?: number;
    synthesisOutputTokens?: number;
  } = {},
  pricer: Pricer = priceForModel,
): FanoutEstimate {
  const perModel = Array.from(modelIds, (id) => estimateCall(id, inputTokens, outputTokens, pricer));

  let synthesizer: CostEstimate | undefined;
  if (opts.synthesizerId !== undefined) {
    // Synthesis reads every answer (≈ prompt + each model's output) and emits a merged answer.
    const synthIn = opts.synthesisInputTokens === undefined ? inputTokens + outputTokens * modelIds.length : opts.synthesisInputTokens;
    const synthOut = opts.synthesisOutputTokens === undefined ? outputTokens : opts.synthesisOutputTokens;
    synthesizer = estimateCall(opts.synthesizerId, synthIn, synthOut, pricer);
  }

  const legs = synthesizer ? [...perModel, synthesizer] : perModel;
  const base = { perModel, synthesizer, modelCount: modelIds.length, upperBoundUsd: null };
  const unknown = { ...base, totalUsd: null, status: "unknown", anyPaid: true } as const;
  if (!perModel.length || !validTokens(inputTokens) || !validTokens(outputTokens)) return unknown;
  let micros = 0;
  for (const leg of legs) {
    if (leg.usd === null) return unknown;
    micros += Math.round(leg.usd * 1e6);
    if (!displayable(micros)) return unknown;
  }
  const anyPaid = legs.some((leg) => !leg.free);
  return { ...base, totalUsd: micros / 1e6, status: anyPaid ? "estimated" : "free", anyPaid };
}
