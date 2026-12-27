import { formatCurrency, formatNumber } from "../i18n/locales";
import { runErrorText, stepErrorText, stepNoteText } from "./run-cost/runError";

/** What the server says beside a refusal text (`errorReason`, api `modules/spend-cap/refusal-reason.ts`): a code and the values its sentence needs. */
export type ErrorReason = { code: string; params: Record<string, string | number> };

export type Say = (key: string, values?: Record<string, string>) => string;

/** undefined = an older server that sends no such field; null = the server knows no reason for its text. */
export function readReason(value: unknown): ErrorReason | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "object" || typeof (value as ErrorReason).code !== "string") return null;
  const { code, params } = value as { code: string; params?: unknown };
  const known = params && typeof params === "object" && !Array.isArray(params) ? Object.entries(params).filter(([, v]) => typeof v === "string" || typeof v === "number") : [];
  return { code, params: Object.fromEntries(known) as ErrorReason["params"] };
}

type Sentence = { key: string; money?: readonly string[]; count?: readonly string[]; name?: readonly string[]; detail?: true };

/** Code → sentence. `detail`: the sentence is said of several reasons, so the server's own text stands small beside it. */
const SENTENCES: Readonly<Record<string, Sentence>> = {
  // Raise a limit or a budget
  RUN_LIMIT_TOO_SMALL: { key: "limitTooSmall", money: ["limitUsd", "callUsd", "leftUsd", "neededUsd"] },
  MONTH_LIMIT_REACHED: { key: "monthLimit" },
  RUN_BUDGET_NO_ROOM: { key: "monthLimit" },
  JOB_BUDGET_EXHAUSTED: { key: "budgetUsed", detail: true },
  JOB_LIMIT_USED: { key: "jobLimit", detail: true },
  RUN_BUDGET_EXHAUSTED: { key: "budgetUsed" },
  ACTION_OVER_BUDGET: { key: "budgetUsed" },
  RUN_COST_SHARE: { key: "costShare", money: ["costUsd", "budgetUsd"], count: ["percent"] },
  CONNECTOR_CAP_REACHED: { key: "connectorCap", detail: true },
  BUDGET_INVALID: { key: "budgetInvalid", detail: true },
  CONNECTOR_CAP_GONE: { key: "connectorGone" },
  // The work ran, or a part of it: never "start again"
  JOB_BUDGET_OVER_AFTER_WORK: { key: "afterWork", detail: true },
  RUN_BUDGET_EXHAUSTED_AFTER_ACTION: { key: "afterAction", detail: true },
  STOPPED_AFTER_WORK: { key: "stoppedAfterWork", detail: true },
  HANDOFF_INCOMPLETE: { key: "handoff", detail: true },
  // Try again later
  SPEND_BUDGET_UNREADABLE: { key: "unreadable" },
  RUN_BUDGET_UNREADABLE: { key: "unreadable" },
  STOP_UNREADABLE: { key: "unreadable" },
  SPEND_UNAVAILABLE: { key: "unreadable" },
  // Change a key, a model or a company
  OWN_KEY_NEEDED: { key: "key" },
  MEMBER_KEY_NEEDED: { key: "memberKey" },
  SPEND_PRICE_UNKNOWN: { key: "price" },
  TEAM_MODEL_DENIED: { key: "team" },
  TEAM_RULES_UNREADABLE: { key: "teamUnread" },
  SPEND_COMPANY_NEEDED: { key: "company" },
  SPEND_COMPANY_INACTIVE: { key: "company" },
  // Somebody has to release it
  SPEND_COST_WAITING: { key: "costWaiting" },
  SPEND_HALTED: { key: "halted" },
  SCOPE_STOPPED: { key: "globalStop" },
  AGENT_LOCKED: { key: "agentLocked", name: ["agent"] },
  STOPPED_BY_SUPPORT: { key: "support" },
  // The run itself
  STEP_FAILURES: { key: "failures", count: ["count"] },
  RUN_TIMED_OUT: { key: "timedOut", detail: true },
  RUN_STOPPED: { key: "stopped" },
  RUN_CHANGED: { key: "changed" },
  STEP_ATTEMPT_SUPERSEDED: { key: "changed" },
  // Refused before anything left
  ACTION_NOT_RUN: { key: "actionNotRun", detail: true },
  CALL_NOT_SENT: { key: "callNotSent", detail: true },
  VOICE_AGENT_DISABLED: { key: "callNotPlaced", detail: true },
  VOICE_AGENT_INACTIVE: { key: "callNotPlaced", detail: true },
  VOICE_CALL_LIMIT: { key: "callNotPlaced", detail: true },
  VOICE_QUOTA_UNREADABLE: { key: "callNotPlaced", detail: true },
  OUTSIDE_CALL_WINDOW: { key: "callNotPlaced", detail: true },
  // It may have been paid
  SPEND_OUTCOME_UNKNOWN: { key: "outcomeUnknown", detail: true },
};

/** Sentences that say of themselves that money may have been spent. */
const SAYS_COST: ReadonlySet<string> = new Set(["budgetUsed", "budgetInvalid", "companyPaid", "jobLimit", "unreadable", "afterWork", "afterAction", "stoppedAfterWork", "outcomeUnknown", "costShare"]);

/** A job stops at its money, or at its time, steps, tokens or retries: only the first is "raise the budget". */
const sentenceOf = ({ code, params }: ErrorReason): Sentence | undefined =>
  code === "JOB_BUDGET_EXHAUSTED" && params.limit !== "usd" ? SENTENCES.JOB_LIMIT_USED : Object.hasOwn(SENTENCES, code) ? SENTENCES[code] : undefined;

/** Texts this app already had: a reached limit, a used-up ceiling, a lost cost limit. Said of the call, not of the run. */
function ownSentence({ code, params }: ErrorReason, t: Say): string | null {
  if (code === "RUN_LOOP_LIMIT") return t("app.runCost.loopLimitReached");
  if (code === "cost-limit-not-enforced") return t("app.runCost.limitLost");
  if (code !== "SPEND_STOPPED") return null;
  return withCost(withScope(t("app.runCost.stepLimitReached"), params, t), params, t);
}

/** Something was sent or paid before this refusal. */
function withCost(said: string, params: ErrorReason["params"], t: Say): string {
  return params.mayHaveCost ? `${said}${said.endsWith("。") ? "" : " "}${t("surface.refusal.paidBefore")}` : said;
}

/** The sentence and whose limit it is, when the server says that. */
function withScope(said: string, params: ErrorReason["params"], t: Say): string {
  const scope = String(params.scope ?? "");
  return ["tenant", "company", "project", "agent", "run", "job"].includes(scope) ? `${said}${said.endsWith("。") ? "" : " "}${t(`app.runCost.limitOf.${scope}`)}` : said;
}

/** The sentence of a code in the language of the app; null when there is none or a value it needs is missing. */
export function refusalSentence(reason: ErrorReason, t: Say, locale: string): string | null {
  const own = ownSentence(reason, t);
  if (own) return own;
  const sentence = sentenceOf(reason);
  if (!sentence) return null;
  const { money = [], count = [], name = [] } = sentence;
  // "Choose one, then try again" is not said before the warning that earlier work may have cost money.
  const key = sentence.key === "company" && reason.params.mayHaveCost ? "companyPaid" : sentence.key;
  const values: Record<string, string> = {};
  for (const field of [...money, ...count, ...name]) {
    const value = reason.params[field];
    if (name.includes(field) ? typeof value !== "string" || !value : typeof value !== "number" || !Number.isFinite(value)) return null;
    // An amount is never rounded to less than the server wrote: a limit "of at least" would then be too small.
    values[field] = typeof value === "string" ? value : money.includes(field) ? formatCurrency(value, "USD", locale, { minimumFractionDigits: 2, maximumFractionDigits: 6 }) : formatNumber(value, locale);
  }
  const plain = t(`surface.refusal.${key}`, values);
  const said = SAYS_COST.has(key) ? plain : withCost(plain, reason.params, t);
  return reason.code === "MONTH_LIMIT_REACHED" ? withScope(said, reason.params, t) : said;
}

export type StoppedAnswer = { text: string; model: string | null };

/** The answer of an earlier model that a Stop left behind (api `modules/pipeline/stopped-answer.ts`). Only of a step without a result:
 * a step that waits in a running run is asked again, and a finished one has its own result. */
export function readStoppedAnswer(step: { status: string; output?: unknown }, live: boolean): StoppedAnswer | null {
  if (step.status !== "FAILED" && (step.status !== "PENDING" || live)) return null;
  const kept = (step.output as { stoppedAnswer?: { text?: unknown; model?: unknown } | null } | null | undefined)?.stoppedAnswer;
  if (typeof kept?.text !== "string" || !kept.text.trim()) return null;
  return { text: kept.text, model: typeof kept.model === "string" && kept.model ? kept.model : null };
}

export type Said = { said: string; detail: string | null };

const OLD = { run: runErrorText, step: stepErrorText, note: stepNoteText } as const;

/**
 * A stored text of a run in the words of the app. The sentences this app already had come first, then the server's code; a text
 * nobody knows gets a general sentence with the text itself as a detail. An older server sends no reason: then it stays as it was.
 */
export function saidRefusal(kind: "run" | "step" | "tool" | "note", text: string, reason: unknown, t: Say, locale: string, stepError?: string | null): Said {
  if (kind !== "tool") {
    const old = OLD[kind](text, t);
    if (old !== text) return { said: old, detail: null };
  }
  const known = readReason(reason);
  if (known === undefined) return { said: kind === "tool" ? stepErrorText(text, t) : text, detail: null };
  const sentence = known && refusalSentence(known, t, locale);
  if (!sentence) return { said: t("surface.refusal.general"), detail: text };
  if (sentenceOf(known)?.detail) return { said: sentence, detail: text };
  // The server may add a sentence of its own behind the refusal in a note.
  const refusal = `Step failed: ${stepError}`;
  const rest = kind === "note" && stepError && text.startsWith(refusal) ? text.slice(refusal.length).trim() : "";
  return { said: sentence, detail: rest || null };
}
