/**
 * BRA-227 PR-1: a sequential step that paused for approval (EXACT_ACTION_APPROVAL ON) is kept PENDING on its own run_steps
 * row and resumed on THAT row after the decision. This module holds the pure parts: the marker on the row, the checkpoint
 * reader (default-deny) and the guidance note the resumed loop starts with. DB access stays in executor.ts / runner.ts.
 *
 * The marker lives in run_steps.output while the row is PENDING (a PENDING row has no output of its own; the completed
 * step overwrites it). No migration.
 */
import type { ChatMessage } from "../../services/ai-client";

/** MCP_RUN_AUTHORITY: the run has no right to the tool any more. Never reached the action, so nothing about it is unknown. */
export const NOT_GIVEN = "the tool is not available to this run any more, so it was not started";

/** What a paused step row carries in `output`. */
export interface ApprovalPauseMarker {
  approvalPause: { approvalIds: string[]; at: string };
}

export function buildApprovalPauseMarker(approvalIds: readonly string[], now: Date = new Date()): ApprovalPauseMarker {
  return { approvalPause: { approvalIds: [...approvalIds], at: now.toISOString() } };
}

/** The approval ids of a paused row, or null when `output` is not an approval-pause marker. */
export function readApprovalPauseMarker(output: unknown): { approvalIds: string[] } | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const marker = (output as { approvalPause?: unknown }).approvalPause;
  if (!marker || typeof marker !== "object") return null;
  const ids = (marker as { approvalIds?: unknown }).approvalIds;
  if (!Array.isArray(ids) || !ids.every((i) => typeof i === "string")) return null;
  return { approvalIds: ids as string[] };
}

/**
 * A worker that claimed a paused row (PENDING -> RUNNING) stamps this on the row. A second worker for the same step
 * (duplicate job: the runner is not a mutual-exclusion lock) then finds no PENDING row but a FRESH claim, and stands
 * down instead of running the step from scratch. The lease is generous: past it the claim is treated as abandoned (a
 * crashed worker) and the step starts fresh, which asks for a NEW approval (default-deny), never runs silently.
 */
export const RESUME_CLAIM_LEASE_MS = 15 * 60 * 1000;

/**
 * An approval can be decided before the ORIGINAL worker has parked its row (another tool of the same turn is still
 * running). The resuming worker then finds the step RUNNING without a pause marker. It waits up to `maxMs` (polling every
 * `pollMs`) for the original to park, but only for a row that started within `runningWindowMs`; past that it starts the
 * step fresh as before (which asks for a new approval). Mutable so tests can shorten it.
 */
export const PARK_WAIT = { maxMs: 30_000, pollMs: 250, runningWindowMs: 10 * 60 * 1000 };

/**
 * `by` is the claiming delivery (job id + attempt) and `approvalIds` the approvals of the paused row: a redelivery that crash
 * recovery authorised needs both to take over the row of a worker that died after claiming it (BRA-227 PR-2b-2, O2).
 */
export function buildResumeClaimMarker(
  now: Date = new Date(),
  by?: string,
  approvalIds?: readonly string[],
  gen: number = 0,
): { approvalResume: { at: string; by?: string; approvalIds?: string[]; gen: number } } {
  return { approvalResume: { at: now.toISOString(), ...(by ? { by } : {}), ...(approvalIds ? { approvalIds: [...approvalIds] } : {}), gen } };
}

/**
 * The resume claim on `output` (any age), or null. `gen` is the crash-recovery generation (run.retryCount) of the claiming
 * delivery, 0 for an ordinary one: only a LATER generation may take a claim over (two recovered deliveries of the same
 * generation never take each other's live claim). Older claims carry no `by`/`approvalIds`/`gen`.
 */
export function readResumeClaim(output: unknown): { at: number; by?: string; approvalIds?: string[]; gen: number } | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const claim = (output as { approvalResume?: unknown }).approvalResume;
  if (!claim || typeof claim !== "object") return null;
  const c = claim as { at?: unknown; by?: unknown; approvalIds?: unknown; gen?: unknown };
  const at = Date.parse(String(c.at));
  if (!Number.isFinite(at)) return null;
  const ids = Array.isArray(c.approvalIds) && c.approvalIds.every((i) => typeof i === "string") ? (c.approvalIds as string[]) : undefined;
  return { at, ...(typeof c.by === "string" ? { by: c.by } : {}), ...(ids ? { approvalIds: ids } : {}), gen: typeof c.gen === "number" && Number.isFinite(c.gen) ? c.gen : 0 };
}

/** True when `output` carries a resume claim younger than the lease (a live resumption is in flight). */
export function isFreshResumeClaim(output: unknown, now: Date = new Date(), leaseMs: number = RESUME_CLAIM_LEASE_MS): boolean {
  if (!output || typeof output !== "object" || Array.isArray(output)) return false;
  const claim = (output as { approvalResume?: unknown }).approvalResume;
  if (!claim || typeof claim !== "object") return false;
  const at = Date.parse(String((claim as { at?: unknown }).at));
  if (!Number.isFinite(at)) return false;
  const age = now.getTime() - at;
  return age >= 0 && age < leaseMs;
}

const ROLES = new Set(["user", "assistant", "tool", "system"]);

/**
 * The messages of a persisted checkpoint, or null when it cannot be trusted (not an object, no messages array, empty,
 * an element that is not a {role, ...} message). Null = the step does NOT resume from it (default-deny): it runs fresh and
 * a new approval is asked for, nothing runs silently.
 */
export function readCheckpointMessages(transcript: unknown): ChatMessage[] | null {
  if (!transcript || typeof transcript !== "object" || Array.isArray(transcript)) return null;
  const messages = (transcript as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  for (const m of messages) {
    if (!m || typeof m !== "object" || typeof (m as { role?: unknown }).role !== "string" || !ROLES.has((m as { role: string }).role)) return null;
  }
  return messages as ChatMessage[];
}

export interface PausedApprovalView {
  id: string;
  status: string;
  /** Approval type (SPEND | INPUT | EXTERNAL_CONTROL | ...). Decides what an APPROVED row means for the model. */
  type?: string;
  toolName?: string;
  /**
   * BRA-227 PR-2b-1 (R): what the executor itself did with an APPROVED SPEND call before the model was asked (approved-calls.ts).
   * Absent = the executor did not try (milestone M: the model must repeat the call).
   */
  execution?: {
    state: "RAN" | "FAILED" | "DEFERRED" | "NOT_RUN" | "UNKNOWN";
    error?: string;
    /** NOT_RUN only: the approval was already used but no result was recorded, so the action MAY have run (one meaning, not "not run"). */
    mayHaveRun?: boolean;
    /** NOT_RUN only: refused before anything was sent; the outcome is known. */
    notSent?: boolean;
    /** The run was waiting before the action could start: the model may ask for it again. */
    askAgain?: boolean;
    /** RAN only: false when the result is not in the checkpoint's tool message (the platform ran it, the result was not kept). */
    resultKept?: boolean;
  };
}

/** The tools whose question means "nobody was at the computer" (run/computer-wait.ts), not a question of the agent. */
const COMPUTER_TOOLS = new Set(["computer_action", "computer_look", "computer_open"]);

/** Read the tool name out of an approval's metadata (written by the gate), tolerating anything else. */
export function toolNameOfApproval(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const n = (metadata as { toolName?: unknown }).toolName;
  return typeof n === "string" ? n.slice(0, 120) : undefined;
}

/**
 * The note the resumed loop starts with (appended to the persisted checkpoint as a user message). Milestone M (the model
 * calls again): an APPROVED SPEND call runs ONLY when the model repeats it with the SAME input (the grant is bound to the
 * exact action; any other input needs a new approval). INPUT answers and EXTERNAL_CONTROL outcomes arrive as separate
 * messages; those types are never told to call again. The note never carries a decision the database does not have:
 * every line is the current status of a real approval row.
 */
export function buildApprovalResumeGuidance(approvals: readonly PausedApprovalView[], noneAsked = false, askedBefore = false): string {
  // An approval was asked in an earlier turn and nothing here continues it: the model has to repeat the call.
  if (noneAsked && askedBefore) return "The run was interrupted between two turns and continues now. A result above that waits for a person's approval means that the call did not run; if it is still needed, call it again with exactly the same input. The other tool results above are complete: do not repeat those calls. Continue the task.";
  // Parked between two turns by a pause or a stop, not by a call of its own.
  if (noneAsked) return "The run was interrupted between two turns and continues now. No call of yours was paused: the tool results above are complete. Do not repeat finished calls; continue the task.";
  const lines = approvals.map((a) => {
    const who = `${a.toolName ?? "tool call"} (approval ${a.id})`;
    switch (a.status) {
      case "APPROVED":
        // Only a SPEND approval is a grant the executor consumes when the model repeats the call. Every other type (and an
        // unknown / missing one: default-deny) must never be told to repeat it.
        if (a.type === "SPEND") {
          switch (a.execution?.state) {
            case "RAN":
              return a.execution.resultKept === false
                ? `- ${who}: APPROVED and ALREADY RUN by the platform, exactly once; its result was NOT kept in the checkpoint. Do NOT call it again.`
                : `- ${who}: APPROVED and ALREADY RUN by the platform, exactly once; its result is in the tool message above. Do NOT call it again.`;
            case "FAILED":
              return `- ${who}: APPROVED and run by the platform, but it FAILED (see the tool message above). Do NOT repeat it without asking the user.`;
            case "NOT_RUN":
              if (a.execution.mayHaveRun) {
                return `- ${who}: APPROVED and its approval was already used: the action MAY HAVE RUN, but its result was not recorded; the outcome is unknown. Do NOT call it again without asking the user.`;
              }
              if (a.execution.askAgain) return `- ${who}: APPROVED, but the run was waiting, so the action was NOT started, and its approval is used. If it is still needed and was not asked for again since, call it again with exactly the same input; a person is asked again.`;
              return `- ${who}: APPROVED, but the platform could NOT run it${a.execution.error ? ` (${a.execution.error})` : ""}${a.execution.notSent || a.execution.error === NOT_GIVEN ? "" : "; its outcome may be unknown"}. Do NOT call it again without asking the user.`;
            case "UNKNOWN":
              // r2 (R1): sent, outcome not known: never "call again" (that is what the default branch below says)
              return `- ${who}: APPROVED and its approval was already used: the action MAY HAVE RUN, but its result was not recorded; the outcome is unknown. Do NOT call it again without asking the user.`;
            case "DEFERRED":
              return `- ${who}: APPROVED but POSTPONED by the platform${a.execution.error ? ` (${a.execution.error})` : ""}; it was not run. Call it again with exactly the same input and it will run once.`;
            default:
              return `- ${who}: APPROVED. Call it again with exactly the same input; it will run once. A different input needs a new approval.`;
          }
        }
        if (a.type === "INPUT" && a.toolName && COMPUTER_TOOLS.has(a.toolName)) {
          return `- ${who}: the owner of the computer ANSWERED; their words, if any, arrive as a separate message. What you asked for was NOT done, and this answer allows nothing by itself. Do what they say. If you go on with the computer: look at the app again if you have a tool for it (what you saw before is out of date), then ask only for what is still needed; the owner decides on each action anew.`;
        }
        if (a.type === "INPUT") {
          return `- ${who}: ANSWERED. The human's answer arrives as a separate message; do NOT call this tool or ask the question again.`;
        }
        if (a.type === "EXTERNAL_CONTROL") {
          // An approved control can still be refused before dispatch (permit expired, connection changed) or fail:
          // the row alone does not say, only the decide handler's message does.
          return `- ${who}: APPROVED. The platform handles this action itself; a separate message says whether it was executed, failed or was not run, or that its outcome is unknown. Until that message arrives the outcome is unknown: do NOT assume it ran and do NOT call it again.`;
        }
        return `- ${who}: APPROVED, but this kind of approval is not repeated by a second call; do NOT call it again.`;
      case "REJECTED":
        return `- ${who}: REJECTED. The human refused; do NOT retry it.`;
      case "PENDING":
        return `- ${who}: PENDING. Not decided yet; do NOT call it yet.`;
      default:
        return `- ${who}: ${a.status}. It cannot be used; do NOT call it again.`;
    }
  });
  return (
    "[Approval update] Your earlier tool call(s) were paused for human approval. Current decisions:\n" +
    (lines.length > 0 ? lines.join("\n") : "- (no approval record found; do not repeat the paused call)") +
    "\nContinue the task from where you stopped."
  );
}

/**
 * Cost to seed into a run's total for steps parked for approval (PENDING rows that carry the approval-pause marker):
 * their paid leg(s) are real spend the runner would otherwise forget (it seeds COMPLETED rows only). Rows without the
 * marker (an interrupted/never-started PENDING step) contribute nothing. One row per stepIndex counts once.
 */
export function pausedStepsCostSeed(rows: ReadonlyArray<{ stepIndex: number; output: unknown; costUsd: unknown }>): number {
  const seen = new Set<number>();
  let total = 0;
  for (const r of rows) {
    if (!readApprovalPauseMarker(r.output) || seen.has(r.stepIndex)) continue;
    seen.add(r.stepIndex);
    total += safeCost(r.costUsd);
  }
  return total;
}

/** Cost of a paused leg stored on the row (never negative, never NaN). */
export function safeCost(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
