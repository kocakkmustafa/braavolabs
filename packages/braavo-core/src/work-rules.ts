/**
 * The server's decisions of the shared work contract (packages/api/src/modules/relay/work-contract.md) as pure
 * functions: no I/O, no clock, nothing calls them yet. Their results are part of the golden vectors (`work.rules`).
 * The caller has already checked who speaks and that the run is theirs; otherwise the answer is `refused`.
 */
import type { ComputerMessage, ContinueCommand, WorkStop, RUN_REFUSALS, WORK_ANSWERS } from "./relay-protocol";
import * as p from "./relay-protocol";

type Refusal = (typeof RUN_REFUSALS)[number];

// ---- claim --------------------------------------------------------------------------------------------------
export interface RunNow {
  /** The claim that holds the run, if its lease lasts. */
  holder: { computerId: string } | null;
  stopped: boolean;
  /** An outside call without a known end. */
  unknownCall: boolean;
  /** The newest point and the only computer that has it; `computerId` null: the server has it. */
  checkpoint: { checkpointId: string; computerId: string | null } | null;
  finishedSteps: { stepId: string; attempt: number }[];
}
export type ClaimAnswer =
  | { answer: "claimed"; goesOnFrom: { checkpointId: string | null; finishedSteps: RunNow["finishedSteps"] } | null }
  | { answer: Refusal };

/** A new claim. The answer never depends on the offer the computer read. */
export function decideClaim(run: RunNow, computerId: string): ClaimAnswer {
  if (run.stopped) return { answer: "stopped" };
  if (run.holder) return { answer: "taken" };
  if (run.unknownCall) return { answer: "unknown-call" };
  const point = run.checkpoint;
  if (point && point.computerId !== null && point.computerId !== computerId) return { answer: "other-computer" };
  if (!point && run.finishedSteps.length === 0) return { answer: "claimed", goesOnFrom: null };
  return { answer: "claimed", goesOnFrom: { checkpointId: point?.checkpointId ?? null, finishedSteps: run.finishedSteps } };
}

// ---- messages of a claim --------------------------------------------------------------------------------------
/** live; stopping: `run-stop` was sent; over: the lease ran out, or the claim or the run has ended. */
export type ClaimState = "live" | "stopping" | "over";
/** The part of a message that decides whether it is still taken. */
export type Spoken = { type: Exclude<ComputerMessage["type"], "run-claim">; state?: string };

/** Whether this kind of message is still taken. Money and the end of a call always are. */
export function decideMessage(claim: ClaimState, msg: Spoken): "ack" | "stopped" | "stale-claim" {
  if (msg.type === "run-settle" || (msg.type === "run-call" && msg.state !== "started")) return "ack";
  if (claim === "over") return "stale-claim";
  if (claim === "live") return "ack";
  const startsNew = msg.type === "run-card" || msg.type === "run-call" ||
    (msg.type === "run-step" && (msg.state === "running" || msg.state === "waiting"));
  return startsNew ? "stopped" : "ack";
}

/** A message with a new `messageId`; `last` is the sequence of the last one that was answered, 0 before the first. */
export function decideOrder(last: number, sequence: number): "ack" | "out-of-order" | "conflict" {
  return sequence === last + 1 ? "ack" : sequence > last ? "out-of-order" : "conflict";
}

/** Whether `state` may follow `last` (`none`: nothing was said) for one step attempt or one call. */
export function mayFollow(what: "step" | "call", last: string, state: string): boolean {
  const table: Record<string, readonly string[]> = what === "step" ? p.RUN_STEP_NEXT : p.RUN_CALL_NEXT;
  return Object.hasOwn(table, last) && table[last].includes(state);
}

// ---- money ----------------------------------------------------------------------------------------------------
type Settle = Extract<ComputerMessage, { type: "run-settle" }>;
export type Booking = Pick<Settle, "stepId" | "attempt" | "cardId" | "model" | "inputTokens" | "outputTokens" | "costMicros" | "basis">;
const SAME: readonly (keyof Booking)[] = ["stepId", "attempt", "cardId", "model", "inputTokens", "outputTokens", "costMicros", "basis"];

/**
 * A settlement for a `callId`. correct: the real cost arrived later; it is written as a new line, the old one stays.
 * Only an unknown cost becomes known, and only a highest possible cost becomes the provider's.
 */
export function decideSettle(booked: Booking | null, next: Booking): "book" | "duplicate" | "correct" | "conflict" {
  if (!booked) return "book";
  if (SAME.every(key => booked[key] === next[key])) return "duplicate";
  if (booked.stepId !== next.stepId || booked.attempt !== next.attempt || booked.cardId !== next.cardId || booked.model !== next.model) return "conflict";
  const later = booked.basis === "unknown" ? next.basis !== "unknown" : booked.basis === "worst-case" && next.basis === "provider";
  return later ? "correct" : "conflict";
}

// ---- cards ----------------------------------------------------------------------------------------------------
/** A decision that comes from another device than the computer that asked. */
export function mayDecide(card: { kind: string; hidden: boolean; open: boolean }, decision: "approved" | "rejected" | "answered"): boolean {
  if (!card.open) return false;
  if (decision === "answered") return card.kind === "question";
  return decision === "rejected" || (card.kind !== "question" && !card.hidden);
}

// ---- continue -------------------------------------------------------------------------------------------------
export interface StoppedNow {
  /** null: the work is not stopped. */
  stop: Pick<WorkStop, "limit" | "scope" | "ownerId" | "kept"> | null;
  /** The value of that limit now and what is used of it now. null: not known. */
  limitNow: number | null;
  usedNow: number | null;
  /** May this person raise it: for step, run and chat whoever may run the work, for the others an administrator. */
  mayRaise: boolean;
}
export type ContinueAnswer = { result: (typeof WORK_ANSWERS)[number]; limitNow: number | null; raise: { scope: string; ownerId: string | null; to: number } | null };

export function decideContinue(now: StoppedNow, c: Pick<ContinueCommand, "checkpointId" | "limit" | "scope" | "ownerId" | "seenLimit" | "newLimit">): ContinueAnswer {
  const say = (result: ContinueAnswer["result"], limitNow: number | null = null): ContinueAnswer => ({ result, limitNow, raise: null });
  const { stop } = now;
  if (!stop || stop.kept.checkpointId !== c.checkpointId || stop.limit !== c.limit || stop.scope !== c.scope || stop.ownerId !== c.ownerId) return say("not-newest");
  if (c.limit !== "money") return say("accepted");
  if (c.newLimit !== null && !now.mayRaise) return say("not-allowed");
  // The limit was taken away meanwhile: there is room, but nothing left to raise.
  if (now.limitNow === null) return say(c.newLimit === null ? "accepted" : "not-newest");
  if (c.newLimit !== null && now.limitNow !== c.seenLimit) return say("limit-changed", now.limitNow);
  if (now.usedNow === null || (c.newLimit ?? now.limitNow) <= now.usedNow) return say("no-room");
  return { result: "accepted", limitNow: null, raise: c.newLimit === null ? null : { scope: c.scope, ownerId: c.ownerId, to: c.newLimit } };
}
