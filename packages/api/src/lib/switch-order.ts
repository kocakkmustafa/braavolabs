import { logger } from "./logger";

/**
 * Switches that only work together. A pair may stand like this and the program starts all the same;
 * it says once at the start what the pair does, so that nobody has to find it out from runs that fail.
 * Only the literal "true" is on, as everywhere these switches are read.
 */
const PAIRS: ReadonlyArray<{ on: string; needs: string; or?: string; effect: string }> = [
  {
    on: "RUN_LOOP_BUDGET", needs: "PROVIDER_SPEND_CAP",
    effect: "every model call of a run is refused, so a run that asks a model fails",
  },
  {
    on: "PROVIDER_SPEND_CAP", needs: "EXACT_ACTION_APPROVAL",
    or: "RUN_TOOL_LOOP", // it also stops a step at the question, so the step waits
    effect: "a step that asks for an approval goes on to its next model call instead of waiting, and a call that the spending limit counts is refused then, so the run can end as failed",
  },
  {
    on: "MCP_RUN_AUTHORITY", needs: "EXACT_ACTION_APPROVAL",
    effect: "a connector tool is given to a run and every call to it is refused, because it cannot be asked for",
  },
  {
    on: "CONNECTOR_CALLS_ALWAYS_ASK", needs: "EXACT_ACTION_APPROVAL",
    effect: "an approved connector call is asked for again instead of being carried out",
  },
  {
    on: "SPEND_CAP_LOCAL_FALLBACK", needs: "PROVIDER_SPEND_CAP",
    effect: "it changes nothing: without the cap no limit refuses a model call",
  },
  ...["PROVIDER_SPEND_CAP", "MCP_SPEND_PARITY", "EXACT_ACTION_APPROVAL"].map((needs) => ({
    on: "CAPPED_CONNECTOR_CALLS", needs, effect: "it changes nothing: paid connector tools follow the other switches alone",
  })),
  {
    on: "CAPPED_CONNECTOR_CALLS", needs: "FREE_CONNECTOR_MARK",
    effect: "a connector without a spend cap of its own runs under the cap, and what it bills is not counted",
  },
  {
    on: "FREE_CONNECTOR_MARK", needs: "PROVIDER_SPEND_CAP",
    effect: "connectors can be marked as free, and none is refused for a missing mark",
  },
  {
    on: "ARTIFACT_REVIEW_WORDS", needs: "ARTIFACT_REVIEW",
    effect: "it changes nothing: no plan or spec reaches a phone",
  },
];

export function switchOrderNotes(env: Record<string, string | undefined> = process.env): string[] {
  return PAIRS.filter((p) => env[p.on] === "true" && env[p.needs] !== "true" && !(p.or && env[p.or] === "true"))
    .map((p) => `${p.on} is on and ${p.needs} is off: ${p.effect}. Switch ${p.needs} on, or ${p.on} off.`);
}

/** One warning per pair, once per process start. It never stops the start. */
export function logSwitchOrder(env?: Record<string, string | undefined>): void {
  for (const note of switchOrderNotes(env)) logger.warn(note);
}
