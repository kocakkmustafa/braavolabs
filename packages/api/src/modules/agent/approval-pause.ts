/**
 * BRA-227 PR-1: the one place that knows how an approval pause looks inside a loop.
 *
 * executeTool returns PENDING_APPROVAL; the loop turns it into an ERROR TEXT on the tool call (the model sees it).
 * The hierarchical runner and the sequential state model both recognise a pause by that text, so the builder and the
 * matcher live together and cannot drift apart.
 */
const PREFIX = "Action paused — waiting for spend approval";

/** The error text a paused call carries. */
export function approvalPauseText(approvalId: string | undefined): string {
  return `${PREFIX} (approval id ${approvalId})`;
}

/**
 * Prisma filter for tool_calls rows that are NOT approval-pending requests. A paused request is recorded (durable history) but
 * nothing was executed, so it must not count toward the per-minute execution rate limit: the approved re-call would otherwise hit
 * the limit AFTER spending its single-use grant (#374 Codex executor.ts:584). NULL errors (every ordinary row) are kept.
 */
export const NOT_APPROVAL_PENDING_CALL: { OR: Array<{ error: null } | { NOT: { error: { startsWith: string } } }> } = {
  OR: [{ error: null }, { NOT: { error: { startsWith: PREFIX } } }],
};

/** Matches the text above (anchored: a model cannot fake it mid-sentence). */
export const APPROVAL_PAUSE_ERROR = /^Action paused — waiting for spend approval/;

/** The approval id inside a pause text, or null when the text is not a pause (or carries no id). */
export function approvalIdFromPauseError(error: string | undefined): string | null {
  if (!error || !APPROVAL_PAUSE_ERROR.test(error)) return null;
  const m = /\(approval id ([^)\s]+)\)/.exec(error);
  return m && m[1] !== "undefined" ? m[1] : null;
}
