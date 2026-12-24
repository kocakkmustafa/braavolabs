/**
 * EK1-06: the text of one model request with marks in place of personal data, and its answer with the values back in place.
 * Used by the two ways out for text to a model, chatCompletion and the local Claude program (agent/claude-local.ts), and by measureCall, so that a hold covers what is really sent.
 * Tool definitions are not masked. Limits: docs/model-text-masking.md.
 */
import type { ChatCompletionResult, ChatMessage } from "../services/ai-client";
import { modelTextMaskingEnabled, personalDataMask, type PersonalDataMask } from "./personal-data";

const NOTE = "\n\nSome personal data in this conversation is replaced by marks such as [EMAIL_1] or [PHONE_2]. Where you mean such a value, in an answer or in a tool call, write its mark exactly as it stands. Never guess the value behind a mark.";

/** Arguments are JSON: every string, key and number in them is masked on its own, so that they stay JSON. */
function maskArguments(json: string, mask: PersonalDataMask["mask"]): string {
  let changed = false;
  const text = (value: string) => {
    const next = mask(value);
    if (next !== value) changed = true;
    return next;
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (typeof value === "number") {
      const next = text(String(value));
      return next === String(value) ? value : next;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, one]) => [text(key), walk(one)]));
    return value;
  };
  let next: unknown;
  try { next = walk(JSON.parse(json)); } catch { return mask(json); }
  return changed ? JSON.stringify(next) : json;
}

export interface ModelText {
  system: string;
  messages: ChatMessage[];
  restore(result: ChatCompletionResult): ChatCompletionResult;
  /** The same for a transport whose whole answer is one text. */
  restoreText(answer: string): string;
}

/** With the switch OFF, or without personal data, exactly what came in. */
export function modelText(system: string, messages: ChatMessage[]): ModelText {
  const same: ModelText = { system, messages, restore: (result) => result, restoreText: (answer) => answer };
  if (!modelTextMaskingEnabled()) return same;
  const data = personalDataMask([system, ...messages.flatMap((m) => [m.content, ...(m.toolCalls ?? []).map((call) => call.argumentsJson)])]);
  const maskedSystem = data.mask(system);
  const masked = messages.map((m) => ({
    ...m,
    content: data.mask(m.content),
    ...(m.toolCalls ? { toolCalls: m.toolCalls.map((call) => ({ ...call, argumentsJson: maskArguments(call.argumentsJson, data.mask) })) } : {}),
  }));
  if (!data.used) return same;
  return {
    system: maskedSystem + NOTE,
    messages: masked,
    restoreText: data.restore,
    // The values hold no quote, backslash or control character, so arguments stay JSON.
    restore: (result) => ({
      ...result,
      content: data.restore(result.content),
      ...(result.toolCalls ? { toolCalls: result.toolCalls.map((call) => ({ ...call, argumentsJson: data.restore(call.argumentsJson) })) } : {}),
    }),
  };
}
