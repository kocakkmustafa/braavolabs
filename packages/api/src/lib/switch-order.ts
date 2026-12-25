import { logger } from "./logger";

/**
 * Switches that only work together. A pair may stand like this and the program starts all the same;
 * it says once at the start what the pair does, so that nobody has to find it out from runs that fail.
 * Only the literal "true" is on, as everywhere these switches are read.
 */
const PAIRS = [
  {
    on: "RUN_LOOP_BUDGET", needs: "PROVIDER_SPEND_CAP",
    effect: "every model call of a run is refused, so a run that asks a model fails",
  },
  {
    on: "PROVIDER_SPEND_CAP", needs: "EXACT_ACTION_APPROVAL",
    effect: "the model is not asked again while a run waits for an approval, so a run that asks for one ends as failed",
  },
] as const;

export function switchOrderNotes(env: Record<string, string | undefined> = process.env): string[] {
  return PAIRS.filter((p) => env[p.on] === "true" && env[p.needs] !== "true")
    .map((p) => `${p.on} is on and ${p.needs} is off: ${p.effect}. Switch ${p.needs} on, or ${p.on} off.`);
}

/** One warning per pair, once per process start. It never stops the start. */
export function logSwitchOrder(env?: Record<string, string | undefined>): void {
  for (const note of switchOrderNotes(env)) logger.warn(note);
}
