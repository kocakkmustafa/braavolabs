import { isLimitLost } from "./consent";

/** The exact refusal of a call because a spending limit is reached (server `modules/spend-cap/spend-stop.ts`); every other refusal is no reached limit. */
const LIMIT_REACHED = /^(?:Step failed: )?Provider spend blocked: (tenant|company|project|agent|run|job)$/;

/** The refusal of a call because the run used up its AI turns or messages between agents (server `loopRefusal`, same file). */
const LOOP_LIMIT = /^(?:Step failed: )?Provider spend blocked: the run's limit of (?:AI turns|messages between agents) is reached\./;

/** The refusal of a call because those ceilings are no longer the ones the run began with (server `LOOP_LIMITS_CHANGED`). The whole text: words put behind it stay visible. */
const LIMITS_CHANGED = /^(?:Step failed: |Stopped before its next call: )?Provider spend blocked: the limits of AI turns and messages were changed after this run had begun\. Start the job as a new run to go on\.$/;

type Say = (key: string) => string;

/** The sentence about a reached limit, and whose limit it is; null for every other text. */
const limitText = (text: string, key: string, t: Say): string | null => {
  const scope = LIMIT_REACHED.exec(text)?.[1];
  if (!scope) return null;
  const said = t(key);
  return said + (said.endsWith("。") ? "" : " ") + t(`app.runCost.limitOf.${scope}`);
};

const loopLimitText = (text: string, t: Say): string =>
  LIMITS_CHANGED.test(text) ? t("app.runCost.loopLimitsChanged") : LOOP_LIMIT.test(text) ? t("app.runCost.loopLimitReached") : text;

/** The stored error of a run: a sentence where this app has one, otherwise as the server wrote it. */
export const runErrorText = (error: string, t: Say): string =>
  isLimitLost(error) ? t("app.runCost.limitLost") : limitText(error, "app.runCost.limitReached", t) ?? loopLimitText(error, t);

/** What a step says of itself: the server also writes its refusal there. A refused worker does not end its run, so nothing is said of the run. */
export const stepNoteText = (note: string, t: Say): string => limitText(note, "app.runCost.stepLimitReached", t) ?? loopLimitText(note, t);

/** The stored error of one step. */
export const stepErrorText = (error: string, t: Say): string => isLimitLost(error) ? t("app.runCost.limitLost") : stepNoteText(error, t);
