// A Stop refuses the next call, or the next model fails. What an earlier model of the same cascade already answered is paid for: it
// travels with the error, so whoever ends the work can hand it over. No decision reads it, nothing more is sent for it, and it is
// never the result of the step.
import { ResumeClaimError } from "../agent/resume-claim";
import { thrownReason, triedBefore } from "../spend-cap/refusal-reason";
import { isSpendBlocked } from "../spend-cap/spend-stop";
import { ScopeStopError } from "./scope-stop-guard";

/** Said instead of "Internal server error" when an earlier model had already answered. */
export const LATER_MODEL_FAILED = "A further model failed to answer. The answer of a model that was asked earlier is kept; it may have cost money.";

export interface StoppedAnswer {
  text: string;
  provider: string | null;
  model: string | null;
  /** The next model failed. Absent: the work was stopped. */
  failed?: true;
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

/** The errors that park a run, refuse an action or answer with a status of their own. By name, like above: the files that define them
 * import this one. */
const NO_FAULT: ReadonlySet<string> = new Set(["HandoffInterrupt", "ApprovalPauseInterrupt", "ActionRefusedError", "AppError"]);

/** Refusals that stand for a fault of the send: a governed send gives its caller no provider error. */
const converted = new WeakSet<object>();

/** The next model did not answer: its provider, the network, a time limit or a fault of ours. A pause, a lost claim, and a refusal that
 * has a status or a reason of its own (a limit, a team rule, a closed conversation) are no fault. */
function isFault(err: unknown): err is Error {
  if (!(err instanceof Error) || err instanceof ResumeClaimError) return false;
  return converted.has(err) || (!NO_FAULT.has(err.name) && !isSpendBlocked(err) && !thrownReason(err));
}

/** Gives the refusal back, and remembers when what it stands for was a fault. */
export function standsFor<E extends Error>(refusal: E, cause: unknown): E {
  if (isFault(cause)) converted.add(refusal);
  return refusal;
}

/** Gives the error back. An empty answer, and every error that is neither a Stop nor a fault, stays as it was. */
export function keepAnswer<E>(err: E, answer: StoppedAnswer | undefined): E {
  if (!answer?.text.trim()) return err;
  if (isStop(err)) kept.set(err, answer);
  else if (isFault(err)) kept.set(err, { ...answer, failed: true });
  else return err;
  return triedBefore(err);
}

export const keptAnswer = (err: unknown): StoppedAnswer | undefined => err && typeof err === "object" ? kept.get(err) : undefined;

/** The field beside a refusal or in the output of a step that did not end; absent without an answer. */
export function stoppedAnswerField(err: unknown): { stoppedAnswer: StoppedAnswer } | Record<never, never> {
  const stoppedAnswer = keptAnswer(err);
  return stoppedAnswer ? { stoppedAnswer } : {};
}
