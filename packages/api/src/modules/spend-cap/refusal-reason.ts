// A refusal in words that a client can say itself: stored text in, `{ code, params }` out, null for every text that is not one
// of ours. Derived when it is read, so runs that ended before this existed have it too and nothing is stored. Pure, no I/O.
//
// What the codes promise about money (a client says no more than this):
//  - CALL_NOT_SENT, ACTION_NOT_RUN and VOICE_*: only reasons whose code path ends before the send. It is said of THIS call; earlier
//    calls of the same run may have cost money.
//  - SPEND_OUTCOME_UNKNOWN: a call that may have left, or whose cost is not settled. Also every reason that is used both before
//    and after a send ("unavailable", "conflict", "duplicate"): what the text does not prove is not claimed.
//  - JOB_BUDGET_OVER_AFTER_WORK, RUN_BUDGET_EXHAUSTED_AFTER_ACTION, STOPPED_AFTER_WORK: something ran before and may have cost money.
//    `mayHaveCost: 1` beside any other code says the same. A client must not invite to repeat such work.
// Some texts are used for two reasons and stay as they are: what tells them apart is on the error (`thrownReason`) or in a record
// beside the text (refusal-mark.ts).
// A new refusal text needs a line here; refusal-reason.test.ts reads the sources and is red without it.
import { LOOP_LIMITS_CHANGED, loopRefusal, SPEND_BLOCKED_PREFIX, SPEND_STOPPED, spendStopScope } from "./spend-stop";

export type RefusalParams = Readonly<Record<string, string | number>>;
export type RefusalReason = Readonly<{ code: string; params: RefusalParams }>;

const say = (code: string, params: RefusalParams = {}): RefusalReason => ({ code, params });

/** The reasons of `Provider spend blocked: <reason>` that are fixed words. The limit scopes are read before. */
const SPEND: Readonly<Record<string, string>> = {
  // The call has no key of the customer to run on.
  "platform-off": "OWN_KEY_NEEDED",
  "platform-key paid calls are off": "OWN_KEY_NEEDED",
  "trial unsupported": "OWN_KEY_NEEDED",
  "member-key-unavailable": "MEMBER_KEY_NEEDED",
  "member-key-only": "MEMBER_KEY_NEEDED",
  "price-unknown": "SPEND_PRICE_UNKNOWN",
  halted: "SPEND_HALTED",
  "unknown-cost": "SPEND_COST_WAITING",
  "company-needed": "SPEND_COMPANY_NEEDED",
  "company-inactive": "SPEND_COMPANY_INACTIVE",
  "budget-unreadable": "SPEND_BUDGET_UNREADABLE",
  "the run waits": "RUN_WAITS",
  // Thrown only before the send.
  unbounded: "CALL_NOT_SENT",
  "unbounded transport": "CALL_NOT_SENT",
  "no enforceable maximum": "CALL_NOT_SENT",
  "budget requires a governed run": "CALL_NOT_SENT",
  "run-budget": "CALL_NOT_SENT",
  "offline route unavailable": "CALL_NOT_SENT",
  "loop requires spend authority": "CALL_NOT_SENT",
  "loop forbidden": "CALL_NOT_SENT",
  "loop unknown": "CALL_NOT_SENT",
  [LOOP_LIMITS_CHANGED]: "CALL_NOT_SENT",
  "invalid resume": "CALL_NOT_SENT",
  "invalid turn": "CALL_NOT_SENT",
  "invalid bound": "CALL_NOT_SENT",
  "tenant mismatch": "CALL_NOT_SENT",
  "expired permit": "CALL_NOT_SENT",
  stopped: "CALL_NOT_SENT",
  incomplete: "CALL_NOT_SENT",
  // After the send, or used on both sides of it. The first three also refuse a repeated step whose earlier call may have left.
  "unverified checkpoint": "SPEND_OUTCOME_UNKNOWN",
  "unverified turn": "SPEND_OUTCOME_UNKNOWN",
  forbidden: "SPEND_OUTCOME_UNKNOWN",
  unavailable: "SPEND_OUTCOME_UNKNOWN",
  "invalid context": "SPEND_OUTCOME_UNKNOWN",
  "pending receipt": "SPEND_OUTCOME_UNKNOWN",
  overrun: "SPEND_OUTCOME_UNKNOWN",
  "provider mismatch": "SPEND_OUTCOME_UNKNOWN",
  "model mismatch": "SPEND_OUTCOME_UNKNOWN",
  duplicate: "SPEND_OUTCOME_UNKNOWN",
  conflict: "SPEND_OUTCOME_UNKNOWN",
  cancelled: "SPEND_OUTCOME_UNKNOWN",
  unknown: "SPEND_OUTCOME_UNKNOWN",
  "loop duplicate": "SPEND_OUTCOME_UNKNOWN",
  "loop conflict": "SPEND_OUTCOME_UNKNOWN",
};

const COST_LIMIT_LOST = "cost-limit-not-enforced";
const LIMIT_TOO_SMALL = /^the run's limit of ([\d.]+) USD is too small\. This call can cost up to ([\d.]+) USD and ([\d.]+) USD is left for it\. Set the limit to at least ([\d.]+) USD\.$/;

function spendReason(reason: string): RefusalReason | null {
  const scope = spendStopScope(reason);
  if (scope) return say(SPEND_STOPPED, { scope });
  if (Object.hasOwn(SPEND, reason)) return say(SPEND[reason]!);
  if (reason === COST_LIMIT_LOST || reason.startsWith(COST_LIMIT_LOST + ":")) return say(COST_LIMIT_LOST);
  for (const kind of ["turns", "agentMessages"] as const) if (reason === loopRefusal(kind)) return say("RUN_LOOP_LIMIT", { kind });
  const small = LIMIT_TOO_SMALL.exec(reason);
  if (!small) return null;
  const [limitUsd, callUsd, leftUsd, neededUsd] = small.slice(1).map(Number) as [number, number, number, number];
  return [limitUsd, callUsd, leftUsd, neededUsd].every(Number.isFinite) ? say("RUN_LIMIT_TOO_SMALL", { limitUsd, callUsd, leftUsd, neededUsd }) : null;
}

/** Which limit of a job is used up: the money when it is among them, else the only one named; none = the text does not say one. */
function jobLimit(list: string | undefined): RefusalParams {
  const named = [...(list ?? "").matchAll(/(?:^|; )(usd|tokens|steps|time|retries): /g)].map(m => m[1]!);
  const limit = named.includes("usd") ? "usd" : named.length === 1 ? named[0]! : null;
  return limit ? { limit } : {};
}

/** The connector was switched off or has no spend cap any more. */
export const CONNECTOR_CAP_GONE = "CONNECTOR_CAP_GONE";
/** The answer to an approved takeover that did not complete: the decision is saved, the state of the run is to be read. */
export const HANDOFF_INCOMPLETE = "HANDOFF_INCOMPLETE";

/** Behind the stop of a loop that had already acted (agent/claude.ts). */
const MAY_REPEAT = ". What was already done stays done; starting the run again may do parts of it a second time.";
const STOPS: ReadonlySet<string> = new Set(["SCOPE_STOPPED", "AGENT_LOCKED", "STOPPED_BY_SUPPORT", "STOP_UNREADABLE"]);

type Rule = readonly [text: RegExp, code: string, params?: (found: RegExpExecArray) => RefusalParams];

/** Whole texts of the run, its governance stops, the global Stop and the refusals of a tool call. */
const RULES: readonly Rule[] = [
  // Budgets and monthly limits
  [/^Monthly spend limit reached$/, "MONTH_LIMIT_REACHED"],
  [/^the monthly spend limit of the (account|company|project|agent) does not cover it; the action was not run$/, "MONTH_LIMIT_REACHED",
    m => ({ scope: m[1] === "account" ? "tenant" : m[1]! })],
  [/^Monthly spend could not be read; run stopped \(fail-closed\)$/, "SPEND_BUDGET_UNREADABLE"],
  [/^(?:the monthly spend|the spend record of this run|what is left of this connector's spend cap) could not be read; the action was not run$/, "SPEND_BUDGET_UNREADABLE"],
  [/^Job budget (?:exhausted(?: \((.+)\))?|exceeded)$/, "JOB_BUDGET_EXHAUSTED", m => jobLimit(m[1])],
  [/^Job budget is invalid; run (?:stopped|not restarted) \(fail-closed\)$/, "BUDGET_INVALID"],
  [/^Invalid budget: /, "BUDGET_INVALID"],
  [/^Run budget exhausted(?: before step execution| before paid replay|; step rerun refused)$/, "RUN_BUDGET_EXHAUSTED"],
  [/^Run budget exhausted after paid replay$/, "RUN_BUDGET_EXHAUSTED_AFTER_ACTION"],
  [/^The spending limit of this step is used up\. The next model was not asked\.(?: What was already done stays done\.)?$/, "CALL_NOT_SENT"],
  [/^The spending limit of this step is used up\. An approved action was already sent; the next model was not asked\.$/, "RUN_BUDGET_EXHAUSTED_AFTER_ACTION"],
  [/^Run cost \$([\d.]+) exceeds (\d+)% of budget \(\$([\d.]+)\)$/, "RUN_COST_SHARE",
    m => ({ costUsd: Number(m[1]), percent: Number(m[2]), budgetUsd: Number(m[3]) })],
  [/^(\d+) consecutive step failures detected$/, "STEP_FAILURES", m => ({ count: Number(m[1]) })],
  [/^Job scope mismatch: run (?:tenant|workspace) differs from its owner$/, "JOB_SCOPE_MISMATCH"],
  // Stops
  [/^Global stop is engaged(?: \((tenant|company)\))?$/, "SCOPE_STOPPED", (m): RefusalParams => m[1] ? { scope: m[1] } : {}],
  [/^Agent "(.+)" is locked$/s, "AGENT_LOCKED", m => ({ agent: m[1]! })],
  [/^Stop state could not be read$/, "STOP_UNREADABLE"],
  [/^This work was stopped by support$/, "STOPPED_BY_SUPPORT"],
  [/^The run was stopped\.$/, "RUN_STOPPED"],
  [/^The run changed while this step was being repeated\.$/, "RUN_CHANGED"],
  [/^Run timed out after (\d+)s(?: \(limit: (\d+)s\))?\.$/, "RUN_TIMED_OUT",
    m => ({ seconds: Number(m[1]), ...(m[2] ? { limitSeconds: Number(m[2]) } : {}) })],
  [/^Run crashed and the retry allowance is exhausted \(retries_exhausted\)\.$/, "RUN_RETRIES_EXHAUSTED"],
  [/^Run failed for an unspecified reason\.$/, "RUN_FAILED_UNSPECIFIED"],
  [/^Team model policy denied dispatch$/, "TEAM_MODEL_DENIED"],
  // A tool call that was refused before it ran
  [/^spending is stopped for this account after an overrun; the action was not run$/, "SPEND_HALTED"],
  [/^the estimated cost is above the remaining budget; the action was not run$/, "ACTION_OVER_BUDGET"],
  [/^the spend cap of this connector is reached; the action was not run$/, "CONNECTOR_CAP_REACHED"],
  [/^this connector no longer has a spend cap; the action was not run$/, CONNECTOR_CAP_GONE],
  [/^Connector "[^"]*" has hit its per-tenant spend cap \(\$[\d.]+\)\. Raise the cap on Settings → Marketplace\.$/, "CONNECTOR_CAP_REACHED"],
  [/^Paid action already requested\. Check the external result before retrying\.$/, "SPEND_OUTCOME_UNKNOWN"],
  [/^(?:the cost of this paid call could not be estimated|this run already made \d+ paid calls|the spend could not be recorded|the database clock could not be read|the amount left for this connector changed|another paid call of this connector is still running|its provider is not known|no [\w-]+ integration is connected for this company|the per-minute limit of this paid tool is not known|the per-minute count of this paid tool could not be read|the paid tool tier is not part of this plan|the (?:plan|subscription source|approval) could not be checked right now|a trial \(sandbox\) or unverified store subscription cannot run paid tools|the provider key is not available right now); the action was not run$/, "ACTION_NOT_RUN"],
  [/^another worker has the run; the action was not run$/, "ACTION_NOT_RUN"],
  [/^Rate limit exceeded: \d+\/\d+ paid calls\/min for "[^"]*"$/, "ACTION_NOT_RUN"],
  [/^Connector tool "[^"]*" changed after the reviewers signed this step; the action was not run$/, "ACTION_NOT_RUN"],
  [/^no budget is defined for this run; a paid call is not run without one$/, "ACTION_NOT_RUN"],
  [/^the run is not running; the paid call was not started$/, "ACTION_NOT_RUN"],
  [/^(?:has no budget share in this context|is not available in this context \(paid calls run only in a sequential pipeline step\)|does not say who pays for it); the action was not run$/, "ACTION_NOT_RUN"],
  [/^Paid connector tools (?:cannot run under the provider spend cap|need an exact-action approval and a budget share); the action was not run$/, "ACTION_NOT_RUN"],
  [/^This paid connector call has no reserved budget; the action was not run$/, "ACTION_NOT_RUN"],
  [/^Connector "[^"]*" changed its price since this tool was offered; the action was not run$/, "ACTION_NOT_RUN"],
  [/^Rate limit for "[^"]*" could not be checked; the action was not run and its approval is unspent$/, "ACTION_NOT_RUN"],
  [/^The approval time could not be checked\. The action was not run\.$/, "ACTION_NOT_RUN"],
  [/^Approval is no longer valid for "[^"]*" \(expired, already used or changed\); the action was not run$/, "ACTION_NOT_RUN"],
  [/^(?:Run stopped before dispatch|Task dispatch unavailable); the action was not started$/, "ACTION_NOT_RUN"],
  [/^Connector "[^"]*" has no spend cap and is not marked as free; the action was not run$/, "CONNECTOR_NOT_FREE"],
  [/^Connector "[^"]*" has spent money without a spend cap\. Set a cap on Settings → Marketplace\.$/, "ACTION_NOT_RUN"],
  [/^is a paid tool and does not run on this path \(it needs a governed pipeline run with an approval and a budget share\)$/, "ACTION_NOT_RUN"],
  [/^requires spend approval and cannot run outside a governed pipeline run$/, "ACTION_NOT_RUN"],
  [/^Deferred: .+; "[^"]*" was not started$/, "ACTION_NOT_RUN"],
  [/^The run could not be read; the action was not started$/, "ACTION_NOT_RUN"],
  // Phone calls: all of these are thrown before the provider is dialled (voice.service.ts)
  [/^Voice agent calls are temporarily unavailable\.$/, "VOICE_AGENT_DISABLED"],
  [/^Voice agent is disabled$/, "VOICE_AGENT_INACTIVE"],
  [/^Outbound calls are outside the permitted calling window\.$/, "OUTSIDE_CALL_WINDOW"],
  [/^Outbound call rate limit hit \((\d+)\/hour for this voice agent\)\. /, "VOICE_CALL_LIMIT", m => ({ limit: Number(m[1]) })],
  [/^Voice agent quota service temporarily unavailable$/, "VOICE_QUOTA_UNREADABLE"],
  // Media and compare
  [/^Conflicting media authority$/, "MEDIA_AUTHORITY_CONFLICT"],
  [/^All (\d+) candidate provider\(s\) failed in multi-model compare: /, "COMPARE_ALL_FAILED", m => ({ count: Number(m[1]) })],
];

/** What the server writes around a refusal: the run around its step, the executor around a tool, a rerun around a Stop. */
const AROUND = [/^Step failed: /, /^Stopped before its next call: /, /^Tool "[^"]*":? /, /; step rerun refused \(scope_stop_engaged\)$/];

/** The code and values of a stored or thrown refusal; null = not one of ours, and nothing is guessed. */
export function refusalReason(text: unknown): RefusalReason | null {
  if (typeof text !== "string" || !text || text.length > 10_000) return null;
  const bare = AROUND.reduce((left, part) => left.replace(part, ""), text);
  if (bare.startsWith(SPEND_BLOCKED_PREFIX)) return spendReason(bare.slice(SPEND_BLOCKED_PREFIX.length));
  if (bare.startsWith(COST_LIMIT_LOST + ":")) return say(COST_LIMIT_LOST);
  if (bare.endsWith(MAY_REPEAT)) {
    const stop = refusalReason(bare.slice(0, -MAY_REPEAT.length));
    return stop && STOPS.has(stop.code) ? say("STOPPED_AFTER_WORK", stop.params.scope ? { scope: stop.params.scope } : {}) : null;
  }
  for (const [pattern, code, params] of RULES) {
    const found = pattern.exec(bare);
    if (found) return say(code, params?.(found));
  }
  return null;
}

/** Their own sentence says that money may have been spent. */
const SAYS_COST: ReadonlySet<string> = new Set(["JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", "STOPPED_AFTER_WORK", "SPEND_OUTCOME_UNKNOWN", "RUN_COST_SHARE"]);
/** A refusal before which something was sent or paid: the client says that too, whatever the reason. */
export const paidBefore = <T extends RefusalReason | null | undefined>(reason: T, paid: boolean): T =>
  reason && paid && !SAYS_COST.has(reason.code) ? { ...reason, params: { ...reason.params, mayHaveCost: 1 } } : reason;

/** Marks a refusal that ended a chain of calls after one of them had been tried. For the words only: no decision reads it. */
export function triedBefore<E>(err: E): E {
  if (err && typeof err === "object" && Object.isExtensible(err)) (err as { mayHaveCost?: boolean }).mayHaveCost = true;
  return err;
}

/** The code of a thrown refusal. The error knows more than its text: a stop after an earlier try, rules that could not be read. */
export function thrownReason(err: unknown): RefusalReason | null {
  const reason = refusalReason(err instanceof Error ? err.message : err);
  const { afterSend, mayHaveCost, rulesUnreadable } = (err && typeof err === "object" ? err : {}) as { afterSend?: unknown; mayHaveCost?: unknown; rulesUnreadable?: unknown };
  return paidBefore(reason?.code === "TEAM_MODEL_DENIED" && rulesUnreadable === true ? say("TEAM_RULES_UNREADABLE") : reason, afterSend === true || mayHaveCost === true);
}

const OF_A_JOB: ReadonlySet<string> = new Set(["JOB_BUDGET_EXHAUSTED", "BUDGET_INVALID", "JOB_SCOPE_MISMATCH"]);
/** The last check of a job, after its work was done and paid: whatever it found, the work ran. */
export const afterWork = (reason: RefusalReason | null): RefusalReason | null =>
  reason && OF_A_JOB.has(reason.code) ? say("JOB_BUDGET_OVER_AFTER_WORK", reason.params) : reason;

/** What a record beside a text says of it (refusal-mark.ts). Without `stepId` it is said of the run. */
export type RefusalMark = Readonly<{ text: string; stepId?: string; reason: RefusalReason }>;
type At = { stepId?: string; paid?: boolean };

/** Texts that are used for more than one reason, or that end a chain of models: only for these a record is looked up. */
const TWO_REASONS: ReadonlySet<string> = new Set([...STOPS, ...OF_A_JOB, "TEAM_MODEL_DENIED", "CONNECTOR_CAP_REACHED", "CALL_NOT_SENT", "OWN_KEY_NEEDED", "MEMBER_KEY_NEEDED"]);
export const mayHaveMark = (text: unknown): boolean => TWO_REASONS.has(refusalReason(text)?.code ?? "");

/** The code of a stored text, with what a record or a cost beside it adds. */
export function storedReason(text: unknown, marks: readonly RefusalMark[] = [], at: At = {}): RefusalReason | null {
  const own = refusalReason(text);
  const mark = own && TWO_REASONS.has(own.code) ? marks.find(m => (at.stepId === undefined || m.stepId === at.stepId) && String(text).includes(m.text)) : undefined;
  return paidBefore(mark?.reason ?? own, at.paid === true);
}

/** The field beside an `error` text: absent without a text, null when the text is not one of ours. */
export const errorReasonField = (error: unknown, marks?: readonly RefusalMark[], at?: At): { errorReason: RefusalReason | null } | Record<never, never> =>
  typeof error === "string" && error ? { errorReason: storedReason(error, marks, at) } : {};

/**
 * The field beside the note (`reasoning`) of a step. The server writes a refusal there too, sometimes with a sentence after it, so
 * the error of the step decides. Every other note is what an agent wrote and has no field.
 */
export function noteReasonField(step: { reasoning?: unknown; error?: unknown }, marks?: readonly RefusalMark[], at?: At): { noteReason: RefusalReason | null } | Record<never, never> {
  const { reasoning, error } = step;
  if (typeof reasoning !== "string") return {};
  if (typeof error === "string" && error && reasoning.startsWith(`Step failed: ${error}`)) return { noteReason: storedReason(error, marks, at) };
  // Without that error it may be an agent's own note: only a text of ours gets a field.
  const known = /^(?:Step failed|Stopped before its next call): /.test(reasoning) ? storedReason(reasoning, marks, at) : null;
  return known ? { noteReason: known } : {};
}

type StepRow = { id?: unknown; costUsd?: unknown; reasoning?: unknown; error?: unknown; toolCalls?: readonly { error?: unknown }[] };

/** A step of GET /runs/:id with the fields beside its texts. */
export function withStepReasons<T extends StepRow>(step: T, marks: readonly RefusalMark[] = []) {
  const stepId = String(step.id ?? ""), at = { stepId, paid: Number(step.costUsd ?? 0) > 0 };
  return {
    ...step, ...errorReasonField(step.error, marks, at), ...noteReasonField(step, marks, at),
    ...(step.toolCalls ? { toolCalls: step.toolCalls.map(call => ({ ...call, ...errorReasonField(call.error, marks, { stepId }) })) } : {}),
  };
}

/** An activity row with the code of its `details.reason`. */
export function withRiskReason<T extends { details?: unknown }>(row: T): T & { errorReason?: RefusalReason | null } {
  const { details } = row;
  if (!details || typeof details !== "object" || Array.isArray(details)) return { ...row };
  const { reason, finalCheck } = details as { reason?: unknown; finalCheck?: unknown };
  return { ...row, ...(finalCheck === true && typeof reason === "string" && reason ? { errorReason: afterWork(refusalReason(reason)) } : errorReasonField(reason)) };
}

/**
 * HTTP status of a spend refusal that no route answered itself. A call that may have been paid stays a 500, as it was: a client
 * must not read it as "refused, nothing happened". The others are a 422, not a 409: clients read a 409 of these routes as "the draft
 * is used up" or "the conversation is closed".
 */
export const spendRefusalStatus = (code: string): 422 | 500 => code === "SPEND_OUTCOME_UNKNOWN" ? 500 : 422;
