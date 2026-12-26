import type { ChatMessage } from "../../services/ai-client";
import { canonicalize } from "../approval/exact-action";
import { approvalIdFromPauseError } from "./approval-pause";

/**
 * RUN_TASK_EFFECTS: the platform did not let a step's action start, or does not know whether an earlier one happened. The step ends
 * FAILED with this text: the model may write a closing answer, but the work the step was asked for is not done.
 */
export class ActionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionRefusedError";
  }
}

/** `later`: the run was only waiting, so the call may be asked for again. */
export type Refusal = "refused" | "later";

/**
 * The first refused action that the turns do not show as done since, or null. The mark stands on the saved result of the call, so it
 * is still there after a pause, an approval or a handoff. Of two equal calls in one turn the one that ran counts. A call to be asked
 * for `later` is settled by the next result of the same call, whatever it is; one that waits for a person has none yet.
 */
export function actionNotDone(messages: readonly ChatMessage[]): { by: Refusal; error: string } | null {
  if (!messages.some((m) => m.refused)) return null;
  const open = new Map<string, { by: Refusal; error: string }>();
  let calls = new Map<string, string>();
  let done: { key: string; ok: boolean }[] = [];
  const endOfTurn = () => {
    for (const { key, ok } of done) if (ok || open.get(key)?.by === "later") open.delete(key);
    done = [];
  };
  for (const m of messages) {
    if (m.role !== "tool") {
      endOfTurn();
      if (m.role === "assistant") calls = new Map((m.toolCalls ?? []).map((c) => [c.id, callKey(c.name, c.argumentsJson)]));
      continue;
    }
    const key = calls.get(m.toolCallId ?? "") ?? m.toolCallId ?? "", error = errorOf(m.content);
    if (m.refused) open.set(key, { by: m.refused, error: error ?? "The action was not started" });
    else if (error === null || approvalIdFromPauseError(error) === null) done.push({ key, ok: error === null });
  }
  endOfTurn();
  const left = [...open.values()];
  return left.find((r) => r.by === "refused") ?? left[0] ?? null;
}

function callKey(name: string, argumentsJson: string): string {
  try { return canonicalize([name, JSON.parse(argumentsJson)]); } catch { return name + argumentsJson; }
}

function errorOf(content: string): string | null {
  try {
    const { error } = JSON.parse(content) as { error?: unknown };
    return typeof error === "string" ? error : null;
  } catch { return null; }
}
