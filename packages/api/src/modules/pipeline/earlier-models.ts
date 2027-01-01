/**
 * A step that asks several models (CASCADE, COMPARE) and is paused before the last one is done: the answers that came before go along in
 * its checkpoint (`run_steps.transcript.earlierModels`), so the step goes on with the model it was at, and no answer is asked and paid
 * for a second time. Beside them stands what the step has spent with which model (`transcript.spentBy`), in every mode: the agent's models or
 * its mode can change during a pause, and the record of the step still names each one that was paid. Only the server writes both, with the
 * saved turns. Pure, no I/O.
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
}

export interface EarlierModels {
  mode: "CASCADE" | "COMPARE";
  answers: EarlierAnswer[];
  /** The model after them has answered a turn already. It is the last one in `spentBy`. */
  begun?: true;
}

/** What one model has cost the step so far, its paid actions included. The last of a list is the one that was at work. */
export interface Spent {
  /** The model that was asked for; null where that is not on record. */
  model: string | null;
  costUsd: number;
  /** Calls of its finished answers that have no list price, and so no row in the ledger. */
  unpriced?: number;
}

const text = (v: unknown): v is string => typeof v === "string";
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const optional = (v: unknown, is: (v: unknown) => boolean) => v === undefined || is(v);

function isAnswer(v: unknown): v is EarlierAnswer {
  const a = v as Partial<EarlierAnswer> | null;
  return !!a && typeof a === "object" && text(a.asked) && text(a.text) && text(a.stopReason) && amount(a.costUsd) && amount(a.inputTokens) &&
    amount(a.outputTokens) && optional(a.provider, text) && optional(a.model, text) && optional(a.unknownModel, text);
}

/** The answers a saved checkpoint carries; null without any, and for anything that is not exactly that. */
export function readEarlierModels(transcript: unknown): EarlierModels | null {
  const saved = (transcript as { earlierModels?: Partial<EarlierModels> | null } | null | undefined)?.earlierModels;
  if (!saved || (saved.mode !== "CASCADE" && saved.mode !== "COMPARE") || !Array.isArray(saved.answers) || saved.answers.length === 0 ||
      !saved.answers.every(isAnswer) || !optional(saved.begun, b => b === true)) return null;
  return saved as EarlierModels;
}

function isSpent(v: unknown): v is Spent {
  const s = v as Partial<Spent> | null;
  return !!s && typeof s === "object" && (s.model === null || text(s.model)) && amount(s.costUsd) && optional(s.unpriced, n => amount(n) && Number.isInteger(n));
}

/** Which model of the step cost what up to this checkpoint; null before the first answered turn, and for anything that is not exactly that. */
export function readSpentBy(transcript: unknown): Spent[] | null {
  const saved = (transcript as { spentBy?: unknown } | null | undefined)?.spentBy;
  return Array.isArray(saved) && saved.length > 0 && saved.every(isSpent) ? saved : null;
}

/** How many calls of unknown price the finished answers of the step stand for. */
export const unpricedEarlier = (transcript: unknown): number => (readSpentBy(transcript) ?? []).reduce((sum, s) => sum + (s.unpriced ?? 0), 0);

/** The list with a further leg of `model`, which is the last one then. */
export function withSpent(spent: readonly Spent[], { model, costUsd, unpriced = 0 }: Spent): Spent[] {
  const before = spent.find(s => s.model === model);
  const calls = (before?.unpriced ?? 0) + unpriced;
  return [...spent.filter(s => s !== before), { model, costUsd: (before?.costUsd ?? 0) + costUsd, ...(calls > 0 ? { unpriced: calls } : {}) }];
}

/** The list brought to what the step's row says: an approved action that ran since then is the work of the model that asked for it. */
export function spentUpTo(spent: readonly Spent[] | null | undefined, stepUsd: number): Spent[] {
  const last = spent?.at(-1);
  if (!spent || !last) return stepUsd > 0 ? [{ model: null, costUsd: stepUsd }] : [];
  const rest = stepUsd - spent.reduce((sum, s) => sum + s.costUsd, 0);
  return [...spent.slice(0, -1), { ...last, costUsd: Math.max(0, last.costUsd + rest) }];
}

/** `costUsd`: with the legs that are not in the result. */
export function keepEarlier(asked: string, run: AgentLoopResult, costUsd: number): EarlierAnswer {
  return {
    asked, text: run.finalContent ?? "", stopReason: run.turns[run.turns.length - 1]?.stopReason ?? "",
    costUsd, inputTokens: run.totalInputTokens, outputTokens: run.totalOutputTokens,
    ...(run.provider ? { provider: run.provider } : {}), ...(run.model ? { model: run.model } : {}),
    ...(run.unknownModel ? { unknownModel: run.unknownModel } : {}),
  };
}

/** The result of that model again. It costs nothing now: what it cost is in the earlier part of the step. */
export function resultOfEarlier(a: EarlierAnswer): AgentLoopResult {
  return {
    finalContent: a.text, totalCostUsd: 0, totalInputTokens: a.inputTokens, totalOutputTokens: a.outputTokens, totalToolCalls: 0,
    turns: [{ content: a.text, toolCalls: [], inputTokens: a.inputTokens, outputTokens: a.outputTokens, costUsd: a.costUsd, stopReason: a.stopReason }],
    ...(a.provider ? { provider: a.provider } : {}), ...(a.model ? { model: a.model } : {}),
    ...(a.unknownModel ? { unknownModel: a.unknownModel } : {}),
  };
}
