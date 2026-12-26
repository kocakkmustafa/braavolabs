import { isLimitLost } from "./consent";

/** The exact refusal of a call because a spending limit is reached (server `modules/spend-cap/spend-stop.ts`); every other refusal is no reached limit. */
const LIMIT_REACHED = /^(?:Step failed: )?Provider spend blocked: (?:tenant|company|project|agent|run|job)$/;

/** The stored error of a run or a step: a sentence where this app has one, otherwise as the server wrote it. */
export const runErrorText = (error: string, t: (key: string) => string): string =>
  isLimitLost(error) ? t("app.runCost.limitLost") : LIMIT_REACHED.test(error) ? t("app.runCost.limitReached") : error;
