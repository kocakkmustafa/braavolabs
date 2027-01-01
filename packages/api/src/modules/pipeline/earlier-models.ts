/**
 * A step that asks several models (CASCADE, COMPARE) and is paused before the last one is done: the answers that came before go along in
 * its checkpoint (`run_steps.transcript.earlierModels`), so the step goes on with the model it was at, and no answer is asked and paid
 * for a second time. Only the server writes them, with the saved turns of the later model. Pure, no I/O.
 */
import type { AgentLoopResult } from "../agent/claude";

/** One finished answer without tool calls: what the choice between the models and the record of the step need of it. */
export interface EarlierAnswer {
  /** The model that was asked for; `model` is the one that answered. */
  asked: string;
  provider?: AgentLoopResult["provider"];
  model?: string;
  unknownModel?: string;
  text: string;
  stopReason: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** Calls behind it that have no list price, and so no row in the ledger. */
  unpriced?: number;
}

export interface EarlierModels {
  mode: "CASCADE" | "COMPARE";
  answers: EarlierAnswer[];
  /** The model after them has answered a turn already. `stepUsd`: what the step had spent when it began; all since then is its own. */
  begun?: { stepUsd: number };
}

const text = (v: unknown): v is string => typeof v === "string";
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const optional = (v: unknown, is: (v: unknown) => boolean) => v === undefined || is(v);

function isAnswer(v: unknown): v is EarlierAnswer {
  const a = v as Partial<EarlierAnswer> | null;
  return !!a && typeof a === "object" && text(a.asked) && text(a.text) && text(a.stopReason) && amount(a.costUsd) && amount(a.inputTokens) &&
    amount(a.outputTokens) && optional(a.provider, text) && optional(a.model, text) && optional(a.unknownModel, text) &&
    optional(a.unpriced, n => amount(n) && Number.isInteger(n));
}

/** The answers a saved checkpoint carries; null without any, and for anything that is not exactly that. */
export function readEarlierModels(transcript: unknown): EarlierModels | null {
  const saved = (transcript as { earlierModels?: Partial<EarlierModels> | null } | null | undefined)?.earlierModels;
  if (!saved || (saved.mode !== "CASCADE" && saved.mode !== "COMPARE") || !Array.isArray(saved.answers) || saved.answers.length === 0 ||
      !saved.answers.every(isAnswer) || !optional(saved.begun, b => amount((b as { stepUsd?: unknown } | null)?.stepUsd))) return null;
  return saved as EarlierModels;
}

/** How many calls of unknown price the kept answers stand for. */
export const unpricedEarlier = (transcript: unknown): number =>
  (readEarlierModels(transcript)?.answers ?? []).reduce((sum, a) => sum + (a.unpriced ?? 0), 0);

/** `costUsd`: all its legs, when an earlier one is not in the result. */
export function keepEarlier(asked: string, run: AgentLoopResult, costUsd = run.totalCostUsd): EarlierAnswer {
  return {
    asked, text: run.finalContent ?? "", stopReason: run.turns[run.turns.length - 1]?.stopReason ?? "",
    costUsd, inputTokens: run.totalInputTokens, outputTokens: run.totalOutputTokens,
    ...(run.provider ? { provider: run.provider } : {}), ...(run.model ? { model: run.model } : {}),
    ...(run.unknownModel ? { unknownModel: run.unknownModel } : {}), ...(run.unpricedTurns ? { unpriced: run.unpricedTurns } : {}),
  };
}

/** The result of that model again. It costs nothing now: what it cost is in the earlier part of the step. */
export function resultOfEarlier(a: EarlierAnswer): AgentLoopResult {
  return {
    finalContent: a.text, totalCostUsd: 0, totalInputTokens: a.inputTokens, totalOutputTokens: a.outputTokens, totalToolCalls: 0,
    turns: [{ content: a.text, toolCalls: [], inputTokens: a.inputTokens, outputTokens: a.outputTokens, costUsd: a.costUsd, stopReason: a.stopReason }],
    ...(a.provider ? { provider: a.provider } : {}), ...(a.model ? { model: a.model } : {}),
    ...(a.unknownModel ? { unknownModel: a.unknownModel } : {}), ...(a.unpriced ? { unpricedTurns: a.unpriced } : {}),
  };
}
