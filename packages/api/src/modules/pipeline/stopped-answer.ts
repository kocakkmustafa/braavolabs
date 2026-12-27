// A Stop refuses the next call. What an earlier model of the same cascade already answered is paid for: it travels with the error, so
// whoever ends the work can hand it over. No decision reads it, nothing more is sent for it, and it is never the result of the step.
import { triedBefore } from "../spend-cap/refusal-reason";
import { ScopeStopError } from "./scope-stop-guard";

export interface StoppedAnswer {
  text: string;
  provider: string | null;
  model: string | null;
}

/** Beside the error, not on it: an error is written to the log with all its fields. */
const kept = new WeakMap<object, StoppedAnswer>();

/** The global Stop, a lock or support refused the call, or the run was cancelled or stopped hard. A pause and a handoff go on later. */
function isStop(err: unknown): err is Error {
  if (err instanceof ScopeStopError) return !err.lost;
  if (!(err instanceof Error) || err.name !== "HandoffInterrupt") return false;
  const { runStatus, handoffLedgerId } = err as { runStatus?: unknown; handoffLedgerId?: unknown };
  return !handoffLedgerId && (runStatus === "CANCELLED" || runStatus === "FAILED");
}

/** Gives the error back. An empty answer, and every error that is no Stop, stays as it was. */
export function keepAnswer<E>(err: E, answer: StoppedAnswer | undefined): E {
  if (!answer?.text.trim() || !isStop(err)) return err;
  kept.set(err, answer);
  return triedBefore(err);
}

export const keptAnswer = (err: unknown): StoppedAnswer | undefined => err && typeof err === "object" ? kept.get(err) : undefined;

/** The field beside a refusal or in the output of a step that did not end; absent without an answer. */
export function stoppedAnswerField(err: unknown): { stoppedAnswer: StoppedAnswer } | Record<never, never> {
  const stoppedAnswer = keptAnswer(err);
  return stoppedAnswer ? { stoppedAnswer } : {};
}
