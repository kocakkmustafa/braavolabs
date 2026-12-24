import type { StepDraft } from "./stage-gates";

/** EKP-08: the named reviewers of a step (`orderedApprovers`), as the step editor of a pipeline changes them. */
export interface StepReviewer { userId: string; name: string }
/** GET /pipelines/:id/reviewers. `lost`: chosen earlier, may not approve any more. */
export interface ReviewerChoice { candidates: StepReviewer[]; lost: Array<{ userId: string; name: string | null }> }

const KEY = "orderedApprovers";
export const MAX_REVIEWERS = 32;

export const hasReviewers = (config: unknown): boolean => !!config && typeof config === "object" && !Array.isArray(config) && KEY in config;

/** The chosen ids in their order; null when something is stored that is no such list. Such a step does not run. */
export function reviewersOf(config: unknown): string[] | null {
  if (!hasReviewers(config)) return [];
  const value = (config as Record<string, unknown>)[KEY];
  return Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && id) && new Set(value).size === value.length ? value : null;
}

/** Row i with these reviewers. None: the setting goes away, because an empty list would stop the step. */
export const setReviewers = (draft: readonly StepDraft[], i: number, ids: readonly string[]): StepDraft[] =>
  draft.map((step, k) => {
    if (k !== i) return step;
    const { config, ...plain } = step;
    const { [KEY]: _old, ...rest } = config ?? {};
    const next = ids.length ? { ...rest, [KEY]: [...ids] } : rest;
    return Object.keys(next).length ? { ...plain, config: next } : plain;
  });

export function movedReviewer(ids: readonly string[], at: number, dir: -1 | 1): string[] {
  const next = [...ids];
  if (next[at] !== undefined && next[at + dir] !== undefined) [next[at], next[at + dir]] = [next[at + dir], next[at]];
  return next;
}

/** The text (app.pipelineDetail.reviewers) for a refusal of the server about the reviewers, else null. */
export function reviewerFailureKey(error: unknown): string | null {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (code === "reviewers_invalid") return "unreadable";
  if (code === "reviewer_not_allowed") return "errorNotAllowed";
  if (code === "reviewer_requester_unconfirmed") return "errorUnconfirmed";
  if (code === "pipeline_steps_changed") return "errorChanged";
  return code === "reviewer_is_requester" ? "errorRequester" : null;
}
