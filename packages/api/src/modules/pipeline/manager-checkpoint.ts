import type { ChatMessage, ChatToolCall, ReasoningCarry } from "../../services/ai-client";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Read only complete manager turns. The system prompt is supplied separately.
 * A truncated checkpoint still starts with the original user and keeps whole turns. */
export function readManagerCheckpoint(transcript: unknown): ChatMessage[] | null {
  if (!record(transcript) || !Array.isArray(transcript.messages)) return null;
  const messages: ChatMessage[] = [];
  const pending = new Set<string>();

  for (const item of transcript.messages) {
    if (!record(item) || typeof item.content !== "string") return null;
    const { role, content, toolCallId, toolCalls } = item;
    if (!messages.length && role !== "user") return null;

    if (role === "tool") {
      if (toolCalls !== undefined || !nonBlank(content) || !nonBlank(toolCallId) || !pending.delete(toolCallId)) return null;
      messages.push({ role, content, toolCallId, ...(item.refused === "refused" || item.refused === "later" ? { refused: item.refused } : {}) });
      continue;
    }

    if (pending.size || toolCallId !== undefined) return null;
    if (role === "user") {
      if (!nonBlank(content) || toolCalls !== undefined) return null;
      messages.push({ role, content });
      continue;
    }

    // A terminal text-only assistant response is not a continuation point.
    // Providers can emit empty assistant text alongside tool calls and reuse IDs next turn.
    if (role !== "assistant" || !Array.isArray(toolCalls) || !toolCalls.length) return null;
    const calls: ChatToolCall[] = [];
    for (const call of toolCalls) {
      if (!record(call)) return null;
      const { id, name, argumentsJson } = call;
      if (!nonBlank(id) || pending.has(id) || !nonBlank(name) || !nonBlank(argumentsJson)) return null;
      pending.add(id);
      // Without it a reasoning model refuses the resumed request; a damaged one is left out.
      const carry = record(call.carry) && nonBlank(call.carry.by) ? { carry: call.carry as unknown as ReasoningCarry } : {};
      calls.push({ id, name, argumentsJson, ...carry });
    }
    messages.push({ role, content, toolCalls: calls });
  }
  return messages.length && !pending.size ? messages : null;
}
