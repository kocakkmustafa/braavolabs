import type { StepDraft } from "./stage-gates";

/** KOD-10: what a second model said about a finished step, and which model is chosen for it. The server says both; see second-read.md there. */
const CODES = ["no_room", "price_unknown", "not_allowed", "no_model", "same_model", "stays_local", "no_text", "too_long", "run_stopped",
  "no_answer", "unreadable", "interrupted", "delegated"] as const;
export type Reading =
  | { state: "ok" | "risky"; model: string; reason: string }
  | { state: "not_read"; model: string; code: (typeof CODES)[number] | "other" };

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The `secondRead` of a step in GET /runs/:id. Absent, or something this page does not know: nothing. */
export function readingOf(value: unknown): Reading | null {
  if (!record(value) || typeof value.model !== "string") return null;
  const { state, model } = value;
  if ((state === "ok" || state === "risky") && typeof value.reason === "string") return { state, model, reason: value.reason };
  return state === "not_read" ? { state, model, code: CODES.find((one) => one === value.code) ?? "other" } : null;
}

/** The `secondRead` of a run: how many steps a second model called risky, and whether the run waits for a person because of one. */
export function runReadingOf(value: unknown): { risky: number; waits: boolean } | null {
  return record(value) && typeof value.risky === "number" ? { risky: value.risky, waits: value.waits === true } : null;
}

/** One entry of GET /companies/:id/second-readers. */
export interface ReaderModel { model: string; provider: string; priced: boolean }
/** `model` "": nobody is named here. */
export interface ReaderChoice { model: string; wait: boolean }

export function readerIn(config: unknown): ReaderChoice {
  const model = record(config) && typeof config.reviewModel === "string" ? config.reviewModel : "";
  return { model, wait: !!model && (config as Record<string, unknown>).reviewWait === true };
}

/** Row i with this second model. None: the settings go away, and the agent's own choice holds again. */
export const setReader = (draft: readonly StepDraft[], i: number, choice: ReaderChoice): StepDraft[] =>
  draft.map((step, k) => {
    if (k !== i) return step;
    const { config, ...plain } = step;
    const { reviewModel: _model, reviewWait: _wait, ...rest } = config ?? {};
    const next = choice.model ? { ...rest, reviewModel: choice.model, ...(choice.wait ? { reviewWait: true } : {}) } : rest;
    return Object.keys(next).length ? { ...plain, config: next } : plain;
  });

const FAILURES: Record<string, string> = {
  review_model_same: "same", review_model_not_served: "notServed", review_model_invalid: "invalid",
  review_model_step: "step", review_model_not_allowed: "notAllowed",
};
/** The text (app.secondRead.error) for a refusal of the server about the second model, else null. */
export function readerFailureKey(error: unknown): string | null {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === "string" && Object.hasOwn(FAILURES, code) ? FAILURES[code]! : null;
}
