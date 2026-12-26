import { isLimitLost } from "./consent";

/** The exact refusal of a call because a spending limit is reached (server `modules/spend-cap/spend-stop.ts`); every other refusal is no reached limit. */
const LIMIT_REACHED = /^(?:Step failed: )?Provider spend blocked: (?:tenant|company|project|agent|run|job)$/;

type Say = (key: string) => string;

/** The stored error of a run: a sentence where this app has one, otherwise as the server wrote it. */
export const runErrorText = (error: string, t: Say): string =>
  isLimitLost(error) ? t("app.runCost.limitLost") : LIMIT_REACHED.test(error) ? t("app.runCost.limitReached") : error;

/** What a step says of itself: the server also writes its refusal there. A refused worker does not end its run, so nothing is said of the run. */
export const stepNoteText = (note: string, t: Say): string => LIMIT_REACHED.test(note) ? t("app.runCost.stepLimitReached") : note;

/** The stored error of one step. */
export const stepErrorText = (error: string, t: Say): string => isLimitLost(error) ? t("app.runCost.limitLost") : stepNoteText(error, t);
