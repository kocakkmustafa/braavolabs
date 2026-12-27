/**
 * BRA-227 PR-2b-1 (R): when a paused sequential step resumes (EXACT_ACTION_APPROVAL ON), the EXECUTOR runs every call a human
 * already APPROVED — before the model is asked anything — instead of hoping the model repeats it (md.16: the approved call runs
 * exactly once; md.18: required before the flag is opened live).
 *
 * Contract (decided by Yönetim 2026-12-05):
 *  - the single source of the input is what the human APPROVED (approval.metadata.input, written by the gate); the model's own
 *    later text never changes it; tenant scope is re-injected by executeTool itself;
 *  - the call goes through the SAME governed `executeTool` (atomic single-use grant, injected tenant scope, call log); the only
 *    difference is `replayApproved`: it may spend an existing grant and opens a new approval only when the person who gave
 *    the yes may not give it any more (`askedAgain`): the step then waits again;
 *  - approvals are replayed in id order; one failing call does not stop the others, and each tool message says which failed;
 *  - a full rate limit DEFERS: not run, grant NOT consumed, recorded on the approval and in the activity log, the model may
 *    still repeat the call with the same input (milestone M stays available);
 *  - AT MOST ONCE: grant spend -> tool -> result written. A crash between the spend and the write leaves the grant spent and
 *    the paused text in the checkpoint; the next resume runs nothing and tells the model the outcome is unknown;
 *  - a run that is not RUNNING (stopped, paused, failed) runs nothing;
 *  - INPUT / EXTERNAL_CONTROL / step-gate approvals are never replayed here (their own paths handle them).
 */
import { ResumeClaimError } from "../agent/resume-claim";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import type { ChatMessage } from "../../services/ai-client";
import { executeTool, toolRateLimitError } from "../agent/tool-executor";
import { getTool, type ToolDefinition } from "../agent/registry";
import { approvalIdFromPauseError, approvalPauseText } from "../agent/approval-pause";
import { deciderStands, yesFell } from "../approval/decider-right";
import { outsideActionSaved } from "../run/run-owner";
import { isMcpRecovery } from "../../lib/mcp-recovery";
import type { PaidSpend } from "../approval/paid-spend";

export type ReplayState = "RAN" | "FAILED" | "DEFERRED" | "NOT_RUN" | "UNKNOWN";

export interface ReplayOutcome {
  approvalId: string;
  toolName?: string;
  state: ReplayState;
  /** Why it did not run / what failed (also what the tool message says). */
  error?: string;
  /** The tool_calls row the execution wrote (RAN / FAILED); the step's usage accounting counts it once. */
  toolCallId?: string;
  /** NOT_RUN / UNKNOWN: the approval was already used and no result is known: the action MAY have run (see the guidance text). */
  mayHaveRun?: true;
  /** NOT_RUN only: the call was refused before anything left the platform (SW-5); its approval is used, its outcome is known. */
  notSent?: true;
  /** With notSent: only the run was waiting, so the model may ask for the action again (a person decides anew). */
  askAgain?: true;
  /** RAN only: false when the result is not in the checkpoint's tool message. */
  resultKept?: false;
  /** Nothing was spent and the call may still run later: the step has to keep this approval when it waits again. */
  mayRunLater?: true;
}

/** The yes of `from` fell with the right of its giver (approval/decider-right.ts): the run waits for `to`, and the step with it. */
export interface AskedAgain { from: string; to: string }

export interface RunApprovedPausedCallsArgs {
  runId: string;
  runStepId: string;
  toolGuard?: import("../agent/tool-executor").ToolGuard;
  claimStartedAt?: Date;
  /** Only approval resumes can be taken over on the same running row. */
  assertResumeClaim?: () => Promise<void>;
  tenantId: string;
  companyId: string;
  autonomy?: "SUPERVISED" | "BALANCED" | "AUTONOMOUS";
  /** The checkpoint messages of the paused step (the last turn holds the paused tool calls). */
  messages: readonly ChatMessage[];
  /** Approval ids from the pause marker. */
  approvalIds: readonly string[];
  extraTools?: Map<string, ToolDefinition>;
  /**
   * The agent's tool allowlist AS OF NOW (agent.tools). The loop lets the model call only these plus the request-scoped connector
   * tools (`extraTools`); a tool removed while its call awaited approval must not run on approval (checked before the grant is spent).
   */
  allowedToolNames: unknown; // Agent.tools is a JSON column. Validate the stored shape at replay time.
  /**
   * PR-4a (A5): the budget share a replayed PAID call spends from (built by the executor from the loaded spend budget, before the
   * replay). Absent = every paid call replays as "no budget share" (permanent refusal). Non-paid tools ignore it.
   */
  spend?: PaidSpend;
}

const NOT_RUN_SUFFIX = "Do not repeat it without asking the user.";
/** MCP_RUN_AUTHORITY: the run has no right to the tool any more. Never reached the action, so nothing about it is unknown. */
const NOT_GIVEN = "the tool is not available to this run any more, so it was not started";
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function toolMessageContent(outcome: { state: ReplayState; error?: string; mayHaveRun?: true; notSent?: true; askAgain?: true }, output: unknown, type?: string): string {
  switch (outcome.state) {
    case "RAN":
      return JSON.stringify(output ?? {});
    case "FAILED":
      return JSON.stringify({ error: `The approved action was run by the platform and failed: ${outcome.error ?? "unknown error"}` });
    case "DEFERRED":
      return JSON.stringify({ error: `The approved action was postponed (${outcome.error ?? "limit reached"}); it was NOT run. Call it again with exactly the same input to run it once.` });
    case "UNKNOWN":
      if (isMcpRecovery(outcome.error)) return JSON.stringify({ error: outcome.error });
      // r2 (R1): a paid call that was sent, outcome not known: the SAME text the model always got for this case
      return JSON.stringify({ error: `The approved action may have run (its approval was already used), but its result was not recorded; the outcome is unknown. ${NOT_RUN_SUFFIX}` });
    default:
      if (outcome.mayHaveRun) {
        // ONE meaning: the approval was used, no result was recorded: it may have run and the outcome is unknown
        return JSON.stringify({ error: `The approved action may have run (its approval was already used), but its result was not recorded; the outcome is unknown. ${NOT_RUN_SUFFIX}` });
      }
      // A question, not an action: what the answer means stands in the note after the results (buildApprovalResumeGuidance).
      if (type === "INPUT") return JSON.stringify({ error: "This call asked a person, who has answered. The platform ran nothing for it. What the answer means stands in the messages below." });
      // Sent by the decision itself (approval/control-dispatch.ts), which leaves its result as a message of the run.
      if (type === "EXTERNAL_CONTROL") {
        return JSON.stringify({ error: `A person allowed this control of an outside automation, and the platform handled it at that moment, not in this step. How it ended stands in the messages below ("External control ..."); if nothing stands there, its outcome is unknown. ${NOT_RUN_SUFFIX}` });
      }
      if (outcome.askAgain) return JSON.stringify({ error: "The approved action was not started, because the run was waiting. Its approval is used. Call it again with exactly the same input; a person is asked again." });
      return JSON.stringify({ error: `The approved action was not run by the platform: ${outcome.error ?? "not runnable"}.${outcome.notSent || outcome.error === NOT_GIVEN ? "" : " Its outcome may be unknown."} ${NOT_RUN_SUFFIX}` });
  }
}

/** Index (in `messages`) of the tool message that carries the pause text of `approvalId`, or -1. */
function pausedToolMessageIndex(messages: readonly ChatMessage[], approvalId: string): number {
  return messages.findIndex((m) => {
    if (m.role !== "tool") return false;
    try {
      const parsed = JSON.parse(m.content) as { error?: unknown; replayableApprovalId?: unknown };
      if (parsed.replayableApprovalId === approvalId) return true; // a transient (postponed / not-yet-run) outcome of this approval
      return typeof parsed.error === "string" && approvalIdFromPauseError(parsed.error) === approvalId;
    } catch {
      return false;
    }
  });
}

/**
 * A worker that stopped after it had asked again left the step with the ids of the yeses that fell. The cards that were opened
 * instead count: their ids, and the checkpoint that names them.
 */
export async function followAskedAgain(
  { runId, tenantId, approvalIds, messages }: { runId: string; tenantId: string; approvalIds: readonly string[]; messages: ChatMessage[] },
): Promise<{ approvalIds: string[]; messages: ChatMessage[] }> {
  const run = { pipeline: { company: { tenantId } } };
  const ids: string[] = [], now = [...messages];
  for (const id of approvalIds) {
    let at = id;
    for (let i = 0; i < 20; i++) { // each round is a person who answered and lost the right
      const row = await prisma.approval.findFirst({ where: { id: at, runId, run }, select: { status: true, metadata: true } });
      if (!row || !yesFell(row)) break;
      const next = await prisma.approval.findFirst({ where: { runId, run, metadata: { path: ["insteadOf"], array_contains: [at] } }, select: { id: true } });
      if (!next) break;
      at = next.id;
    }
    const idx = at === id ? -1 : pausedToolMessageIndex(now, id);
    if (idx >= 0) now[idx] = { ...now[idx], content: JSON.stringify({ error: approvalPauseText(at) }) };
    ids.push(at);
  }
  return { approvalIds: [...new Set(ids)], messages: now };
}

const ASKED_AGAIN = "the same action was asked for again later, and that newer answer counts";

/** The same action has a newer card, opened after this yes: two yes for one action must not run it twice. */
async function askedAgain(row: { id: string; runId: string; actionHash: string | null; decidedAt: Date | null }, tenantId: string): Promise<boolean> {
  if (!row.actionHash || !row.decidedAt) return false;
  const where = { runId: row.runId, tenantId, actionHash: row.actionHash, id: { not: row.id }, createdAt: { gt: row.decidedAt } };
  if (await prisma.approval.count({ where }) === 0) return false;
  const newer = await prisma.approval.findMany({ where, select: { metadata: true } });
  // A card that was opened instead of another one (its yes fell) is the question of that call, not of this one. One that was
  // there before and only took that question on (`ownCall`, tool-executor.ts) counts as before.
  return newer.some(({ metadata }) => {
    const { insteadOf, ownCall } = asRecord(metadata);
    return !Array.isArray(insteadOf) || ownCall === true || insteadOf.includes(row.id);
  });
}

/**
 * The approved actions of this step that were not done: approved, never used, and not asked for again since. Read when the step waits
 * again (they stay with it) and when it ends (the person is told). An unreadable state keeps them: nothing runs by that.
 */
export async function approvedNotDone(outcomes: readonly ReplayOutcome[], runId: string, tenantId: string): Promise<ReplayOutcome[]> {
  const open = outcomes.filter((o) => o.state === "DEFERRED" || (o.state === "NOT_RUN" && !o.mayHaveRun && !o.notSent));
  if (open.length === 0) return [];
  try {
    const rows = await prisma.approval.findMany({
      where: { id: { in: open.map((o) => o.approvalId) }, runId, tenantId, type: "SPEND", status: "APPROVED", consumedAt: null },
      select: { id: true, runId: true, actionHash: true, decidedAt: true },
    });
    const left = new Set<string>();
    for (const row of rows) if (!await askedAgain(row, tenantId)) left.add(row.id);
    return open.filter((o) => left.has(o.approvalId));
  } catch (err) {
    logger.warn({ runId, err }, "approved call: could not read which approved actions are still open");
    return open.filter((o) => o.mayRunLater);
  }
}

/** What the step says about them, for the person who gave the yes. */
export function notDoneText(open: readonly ReplayOutcome[]): string {
  return open.map((o) => `The action "${o.toolName ?? "tool call"}" was approved but was not done: ${o.error ?? "it could not be started"}. Nothing was sent.`).join(" ");
}

export async function runApprovedPausedCalls(args: RunApprovedPausedCallsArgs): Promise<{ messages: ChatMessage[]; outcomes: ReplayOutcome[]; askedAgain: AskedAgain[] }> {
  const { runId, runStepId, tenantId, companyId } = args;
  const runScope = { pipeline: { company: { tenantId } } };
  const messages: ChatMessage[] = args.messages.map((m) => ({ ...m }));
  const outcomes: ReplayOutcome[] = [];
  const replaced: AskedAgain[] = [];

  const rows = await prisma.approval.findMany({
    where: { id: { in: [...args.approvalIds] }, runId, run: runScope },
    orderBy: { id: "asc" },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Those whose yes fell come last: the first of them makes the run wait, and a good yes would run out meanwhile.
  const fallen = new Set<string>();
  for (const r of rows) {
    if (r.status === "APPROVED" && !r.consumedAt && !await deciderStands(prisma, r, { tenantId, runId })) fallen.add(r.id);
  }
  const ordered = [...new Set(args.approvalIds)].sort((a, b) => Number(fallen.has(a)) - Number(fallen.has(b)) || (a < b ? -1 : 1));

  const record = async (approvalId: string, outcome: ReplayOutcome, recordOnApproval: boolean) => {
    outcomes.push(outcome);
    if (!recordOnApproval) return;
    try {
      const current = await prisma.approval.findFirst({ where: { id: approvalId, runId, run: runScope }, select: { metadata: true } });
      const meta = asRecord(current?.metadata);
      const { state: existing, notSent: existingNotSent } = asRecord(meta.execution);
      // a loser of a double-resume race must not overwrite what the winner recorded
      if (outcome.state === "NOT_RUN" && (existing === "RAN" || existing === "FAILED" || existing === "UNKNOWN" || (existingNotSent === true && !outcome.notSent))) return;
      // r2 (R1): "result unknown" never replaces a recorded result either
      if (outcome.state === "UNKNOWN" && (existing === "RAN" || existing === "FAILED")) return;
      await prisma.approval.updateMany({
        where: { id: approvalId, runId, run: runScope },
        data: { metadata: { ...meta, execution: { state: outcome.state, at: new Date().toISOString(), ...(outcome.error ? { error: outcome.error.slice(0, 500) } : {}), ...(outcome.notSent ? { notSent: true } : {}), ...(outcome.askAgain ? { askAgain: true } : {}) } } as never },
      });
      const action = { RAN: "approval.executed", FAILED: "approval.execution_failed", DEFERRED: "approval.run_deferred", NOT_RUN: "approval.run_skipped", UNKNOWN: "approval.run_outcome_unknown" }[outcome.state];
      await prisma.activityLog.create({
        data: { tenantId, actor: "system", action, resource: "approval", resourceId: approvalId, details: { runId, toolName: outcome.toolName ?? null, state: outcome.state, ...(outcome.error ? { error: outcome.error.slice(0, 300) } : {}) } as never },
      });
    } catch (err) {
      logger.warn({ runId, approvalId, err }, "approved call: recording the outcome failed (non-fatal)");
    }
  };

  const persist = async () => {
    try {
      const where = {
        id: runStepId, run: runScope,
        ...(args.claimStartedAt ? { status: "RUNNING" as const, startedAt: args.claimStartedAt } : {}),
      };
      const row = await prisma.runStep.findFirst({ where, select: { transcript: true } });
      if (!row) return;
      await prisma.runStep.updateMany({
        where,
        data: { transcript: { ...asRecord(row?.transcript), messages } as never, ...outsideActionSaved(runId) },
      });
    } catch (err) {
      logger.warn({ runId, runStepId, err }, "approved call: persisting the checkpoint failed (non-fatal)");
    }
  };

  for (const approvalId of ordered) {
    if (args.toolGuard?.paused) break;
    await args.assertResumeClaim?.();
    const row = byId.get(approvalId);
    if (!row) {
      outcomes.push({ approvalId, state: "NOT_RUN", error: "approval not found" });
      continue;
    }
    const meta = asRecord(row.metadata);
    const toolName = typeof meta.toolName === "string" ? meta.toolName : undefined;
    // Only a decided-APPROVED tool-call SPEND approval is replayable; everything else stays as the pause text says.
    if (row.status === "PENDING" && meta.askedAgain) {
      replaced.push({ from: approvalId, to: approvalId }); // still open (followAskedAgain): the step waits for it
      continue;
    }
    if (row.status !== "APPROVED") {
      outcomes.push({ approvalId, toolName, state: "NOT_RUN", error: `approval is ${row.status}` });
      continue;
    }
    // `transient`: nothing was spent and the call may still run later (rate limit, run not running, internal error). The message the
    // model sees is still the TRUE state, but it carries `replayableApprovalId` (teyit r4 B-1): the loop seeds its checkpoint from
    // these messages, so a step cut and re-parked afterwards must still FIND the approved call on the next resume
    // (`pausedToolMessageIndex` recognises the marker); otherwise "not in the checkpoint" and the approved action would be lost.
    const finish = async (state: ReplayState, error: string | undefined, output: unknown, idx: number, toolCallId?: string, transient = false, mayHaveRun = false, notSent = false, askAgain = false) => {
      const outcome: ReplayOutcome = { approvalId, toolName, state, ...(error ? { error } : {}), ...(toolCallId ? { toolCallId } : {}), ...(mayHaveRun ? { mayHaveRun: true as const } : {}), ...(notSent ? { notSent: true as const } : {}), ...(askAgain ? { askAgain: true as const } : {}), ...(transient && idx >= 0 ? { mayRunLater: true as const } : {}) };
      if (idx >= 0) {
        // RUN_TASK_EFFECTS: the step does not end COMPLETED without an action a person allowed.
        if (transient && process.env.RUN_TASK_EFFECTS === "true") messages[idx] = { ...messages[idx], refused: "later" };
        const content = toolMessageContent(outcome, output, row.type);
        messages[idx] = { ...messages[idx], content: transient ? JSON.stringify({ ...(JSON.parse(content) as Record<string, unknown>), replayableApprovalId: approvalId }) : content };
        await persist();
      }
      await record(approvalId, outcome, true);
    };
    // Unreadable counts as used: the safe side.
    const stillUnused = () => prisma.approval.findFirst({ where: { id: approvalId, runId, run: runScope }, select: { status: true, consumedAt: true } })
      .then((now) => now?.status === "APPROVED" && now.consumedAt === null, () => false);
    const idx = pausedToolMessageIndex(messages, approvalId);
    if (row.type !== "SPEND" || !toolName || meta.gate === "step" || meta.input === undefined) {
      await finish("NOT_RUN", row.type === "EXTERNAL_CONTROL" ? "handled when it was allowed, not by the step" : "not a replayable tool call", undefined, idx);
      continue;
    }
    if (row.consumedAt) {
      // md.18 (11) (teyit r4): a USED grant is not "not run". A step cut after its approved call ran is parked and resumed again, and
      // this loop then meets the spent approval a second time. The outcome the first replay RECORDED on the approval is reported as
      // it was (RAN / FAILED; its result is already in the checkpoint's tool message); nothing is run again and nothing is rewritten.
      const execution = asRecord(meta.execution);
      // A record counts only if it was written AFTER the grant was spent: a FAILED written by an earlier attempt that never reached
      // the spend says nothing about the attempt that did (that one may have run and died before writing).
      const recordedAt = typeof execution.at === "string" ? Date.parse(execution.at) : NaN;
      const recordIsOfTheSpend = Number.isFinite(recordedAt) && recordedAt >= row.consumedAt.getTime();
      if (recordIsOfTheSpend && execution.state === "UNKNOWN" && toolName.startsWith("mcp_") && isMcpRecovery(execution.error)) {
        const outcome: ReplayOutcome = { approvalId, toolName, state: "UNKNOWN", mayHaveRun: true, error: execution.error };
        if (idx >= 0) {
          messages[idx] = { ...messages[idx], content: toolMessageContent(outcome, undefined) };
          await persist();
        }
        outcomes.push(outcome);
        continue;
      }
      // SW-5: refused before anything was sent. Only a record with this mark counts: a plain NOT_RUN can come from the loser of a
      // double resume while the winner is still running the call.
      if (execution.state === "NOT_RUN" && execution.notSent === true && recordIsOfTheSpend) {
        const outcome: ReplayOutcome = { approvalId, toolName, state: "NOT_RUN", notSent: true, ...(execution.askAgain === true ? { askAgain: true as const } : {}), ...(typeof execution.error === "string" ? { error: execution.error } : {}) };
        if (idx >= 0) {
          messages[idx] = { ...messages[idx], content: toolMessageContent(outcome, undefined) };
          await persist();
        }
        outcomes.push(outcome);
        continue;
      }
      if ((execution.state === "RAN" || execution.state === "FAILED") && recordIsOfTheSpend) {
        const error = typeof execution.error === "string" ? execution.error : undefined;
        const resultNotKept = idx >= 0; // the pause text is still there: the result never reached the checkpoint
        const outcome: ReplayOutcome = { approvalId, toolName, state: execution.state, ...(error ? { error } : {}), ...(resultNotKept && execution.state === "RAN" ? { resultKept: false as const } : {}) };
        if (resultNotKept) {
          // say that it ran, never leave "waiting"; FAILED goes in the error field, like a fresh FAILED result does
          messages[idx] = {
            ...messages[idx], refused: undefined,
            content: execution.state === "FAILED"
              ? JSON.stringify({ error: `The approved action was run by the platform and failed: ${error ?? "unknown error"}` })
              : JSON.stringify({ result: "The approved action was already run by the platform exactly once; its result was not kept in this checkpoint. Do not repeat it." }),
          };
          await persist();
        }
        outcomes.push(outcome);
        continue;
      }
      // Spent, but no outcome was written (a crash between the grant spend and the result write): the action MAY have run. The code
      // never runs it again; the model is told its outcome is unknown and not to repeat it without asking the user.
      {
        const outcome: ReplayOutcome = { approvalId, toolName, state: "NOT_RUN", mayHaveRun: true, error: "the approval was already used; no result was recorded" };
        if (idx >= 0) {
          messages[idx] = { ...messages[idx], content: toolMessageContent(outcome, undefined) };
          await persist();
        }
        outcomes.push(outcome); // not recorded on the approval: it says nothing new and must not overwrite a later RAN/FAILED record
      }
      continue;
    }
    if (idx < 0) {
      await finish("NOT_RUN", "the paused call is not in the checkpoint", undefined, -1);
      continue;
    }
    // md.18 (14): nothing after the first executed call may escape this loop. A later approval whose checks break (a database
    // fault) is reported NOT_RUN / outcome unknown / do not repeat, so the model is never left with the stale "call it again, it
    // will run once" guidance for a call that already ran, and the calls that did run keep their outcome and usage ids.
    try {
      if (await askedAgain(row, tenantId)) {
        messages[idx] = { ...messages[idx], refused: undefined };
        await finish("NOT_RUN", ASKED_AGAIN, undefined, idx, undefined, false, false, true);
        continue;
      }
      const run = await prisma.run.findFirst({ where: { id: runId, ...runScope }, select: { status: true } });
      if (run?.status !== "RUNNING") {
        await finish("NOT_RUN", `the run is ${run?.status ?? "unknown"}, not running`, undefined, idx, undefined, true);
        continue;
      }
      // A JSON string also has includes(), but matches substrings instead of exact tool names.
      const names = args.allowedToolNames;
      if (!Array.isArray(names) || (!names.includes(toolName) && !args.extraTools?.has(toolName))) {
        await finish("NOT_RUN", "the tool is no longer available to this agent", undefined, idx);
        continue;
      }
      const def = args.extraTools?.get(toolName) ?? getTool(toolName);
      // The agent may still name it, but the run is not given it: a connector that was removed, or one this run has no right to
      // (MCP_RUN_AUTHORITY). Nothing was started, so this is no failure of the action.
      if (!def) {
        await finish("NOT_RUN", process.env.MCP_RUN_AUTHORITY === "true" ? NOT_GIVEN : "the tool is not available to this run any more", undefined, idx);
        continue;
      }
      const limited = await toolRateLimitError(toolName, def.meta?.rateLimit, companyId).catch(() => null);
      if (limited) {
        await finish("DEFERRED", limited, undefined, idx, undefined, true);
        continue;
      }
      await args.assertResumeClaim?.();
      try {
        const res = await executeTool(toolName, meta.input, {
          runId,
          runStepId, ...(args.toolGuard ? {toolGuard:args.toolGuard,claimStartedAt:args.claimStartedAt,toolOrdinal:"approval:"+approvalId} : {}),
          companyId,
          tenantId,
          ...(args.autonomy ? { autonomy: args.autonomy } : {}),
          ...(args.extraTools ? { extraTools: args.extraTools } : {}),
          replayApproved: true,
          // PR-4a (A4): the replay spends ITS OWN approval (never "the oldest eligible grant" of the same action)
          replayApprovalId: approvalId,
          // PR-4a (A5): a paid call replays only with the executor's budget share (absent = refused permanently, as before) and
          // only from the sequential executor, which is the only caller of this function
          ...(args.spend ? { spend: args.spend } : {}),
          sequential: true as const,
        });
        // PR-4b (D-5): a paid call that was SENT but whose outcome is unknown (timeout, dropped connection): the approval was spent and the estimate
        // counts; reported "result unknown, do not repeat" (never "ran and failed", never "not run"); this approval never runs again
        // RUN_TASK_EFFECTS: the mark stays on the saved result, so that the step does not end COMPLETED without this action
        const { refused: _before, ...message } = messages[idx];
        messages[idx] = { ...message, ...(res.refused ? { refused: res.refused } : {}) };
        const waited = !res.paidRefused && (res.refused === "later" || (!!res.notStarted && !res.refused));
        if (res.outcomeUnknown || (res.status === "FAILED" && toolName.startsWith("mcp_") && isMcpRecovery(res.error))) await finish("UNKNOWN", res.error ?? "the outcome of the paid call is unknown", undefined, idx, res.toolCallId, false, true);
        else if (res.grantClockUnavailable || res.notAsked) await finish("NOT_RUN", res.error, undefined, idx, undefined, true);
        else if (res.replayUnavailable) await finish("NOT_RUN", res.error ?? "tool unavailable", undefined, idx);
        else if (res.replayRefused) await finish("NOT_RUN", "the approval can no longer be used (expired, already used or changed)", undefined, idx);
        else if (res.paidRefused) await finish("NOT_RUN", res.error ?? "the paid call was refused", undefined, idx, undefined, !res.paidRefusedPermanent); // permanent (no budget share): final, no replayable marker (r3 M3) // refused BEFORE the grant was spent: not run, approval intact (r2 N3)
        else if (res.rateLimited) await finish("DEFERRED", res.error ?? "rate limit", undefined, idx, undefined, true); // refused BEFORE the grant was spent (md.18 (13))
        else if (res.status === "COMPLETED") await finish("RAN", undefined, res.output, idx, res.toolCallId);
        else if (res.status === "PENDING_APPROVAL" && res.approvalId) {
          // Not done and asked again: the call stands in the checkpoint as one that waits, for the new card.
          messages[idx] = { ...messages[idx], content: JSON.stringify({ error: approvalPauseText(res.approvalId) }) };
          await persist();
          replaced.push({ from: approvalId, to: res.approvalId });
        } else if (res.status === "PENDING_APPROVAL") await finish("NOT_RUN", "the call asked for a new approval", undefined, idx);
        // The run was paused before the approval was spent: it is still good, and the next pass runs the action.
        else if (waited && await stillUnused()) await finish("NOT_RUN", res.error, undefined, idx, res.toolCallId, true);
        else if (waited) await finish("NOT_RUN", (res.error ?? "refused") + ". Nothing was sent; a new request needs a new approval", undefined, idx, res.toolCallId, false, false, true, true);
        else if (res.refused && !res.paidRefused) await finish("NOT_RUN", `${res.error ?? "refused"}. Nothing was sent; a new request needs a new approval`, undefined, idx, res.toolCallId, false, false, true);
        else if (res.notSent) await finish("NOT_RUN", `${res.error ?? "refused"}. Nothing was sent; a new request needs a new approval`, undefined, idx, res.toolCallId, false, false, true); // SW-5
        else await finish("FAILED", res.error ?? "tool failed", undefined, idx, res.toolCallId);
      } catch (err) {
        if (err instanceof ResumeClaimError) throw err;
        // It was asked again before the error: the new card counts.
        const next = await followAskedAgain({ runId, tenantId, approvalIds: [approvalId], messages }).catch(() => null);
        if (next && next.approvalIds[0] !== approvalId) {
          messages[idx] = next.messages[idx]!;
          await persist();
          replaced.push({ from: approvalId, to: next.approvalIds[0]! });
        }
        // An approval nobody spent: the call never started, and it still waits for the next pass.
        else if (await stillUnused()) await finish("NOT_RUN", "it could not be started after an internal error", undefined, idx, undefined, true);
        else await finish("FAILED", err instanceof Error ? err.message : String(err), undefined, idx);
      }
    } catch (err) {
      // Also the interrupt of a cancelled run (by name: agent/claude is not loaded here): it is no internal error.
      if (err instanceof ResumeClaimError || (err instanceof Error && err.name === "HandoffInterrupt")) throw err;
      logger.warn({ runId, approvalId, err }, "approved call: replay of this approval broke — reporting it as not run (outcome unknown)");
      await finish("NOT_RUN", "its state could not be confirmed after an internal error", undefined, idx, undefined, true);
    }
  }
  return { messages, outcomes, askedAgain: replaced };
}
