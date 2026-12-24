/**
 * EK1-06: the text of one model request with marks in place of personal data, and its answer with the values back in place.
 * Used by every way out for text to a language model, chatCompletion and the local Claude program (agent/claude-local.ts,
 * company/builder.ts), and by measureCall, so that a hold covers what is really sent. Tool definitions are not masked.
 * Limits: docs/model-text-masking.md.
 */
import type { ChatCompletionResult, ChatMessage } from "../services/ai-client";
import { modelTextMaskingEnabled, personalDataMask, type PersonalDataMask } from "./personal-data";

const note = (mark: string) => `\n\nSome personal data in this conversation is replaced by marks such as ${mark}. Where you mean such a value, in an answer or in a tool call, write its mark exactly as it stands. Never guess the value behind a mark. A value may hold spaces, brackets or a plus sign: put its mark in quotes in a shell command.`;

/** Arguments are JSON, and so are most tool results: every text and number in them is masked on its own; all else stays character for character. */
function maskJson(json: string, mask: PersonalDataMask["mask"]): string {
  try { JSON.parse(json); } catch { return mask(json); }
  const token = /"|-?\d[\d.eE+-]*/g;
  let out = "";
  let from = 0;
  for (let m = token.exec(json); m; m = token.exec(json)) {
    if (m[0] === "\"") { // to the quote that has no backslash of its own; a pattern for it fails on very long texts
      let end = m.index + 1;
      while (json[end] !== "\"") end += json[end] === "\\" ? 2 : 1;
      token.lastIndex = end + 1;
    }
    const raw = json.slice(m.index, token.lastIndex);
    const value = m[0] === "\"" ? JSON.parse(raw) as string : raw;
    const next = mask(value);
    if (next === value) continue;
    out += json.slice(from, m.index) + JSON.stringify(next);
    from = token.lastIndex;
  }
  return from ? out + json.slice(from) : json;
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
    content: m.role === "tool" ? maskJson(m.content, data.mask) : data.mask(m.content),
    ...(m.toolCalls ? { toolCalls: m.toolCalls.map((call) => ({ ...call, argumentsJson: maskJson(call.argumentsJson, data.mask) })) } : {}),
  }));
  if (!data.example) return same;
  return {
    system: maskedSystem + note(data.example),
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
