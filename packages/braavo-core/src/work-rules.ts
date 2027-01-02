/**
 * The server's decisions of the shared work contract (packages/api/src/modules/relay/work-contract.md) as pure
 * functions: no I/O, no clock, nothing calls them yet. Their results are part of the golden vectors (`work.rules`).
 * The caller has already checked who speaks and that the run is theirs; otherwise the answer is `refused`.
 */
import type { ComputerMessage, ContinueCommand, WorkStop, RUN_REFUSALS, WORK_ANSWERS } from "./relay-protocol";
import * as p from "./relay-protocol";

type Refusal = (typeof RUN_REFUSALS)[number];

// ---- the run and its claim ------------------------------------------------------------------------------------
/** offered: may be claimed. limit, paused: rests until a person answers. ended: over for good. */
export type RunState = "offered" | "claimed" | "limit" | "paused" | "ended";
export type StopMode = (typeof p.RUN_STOP_MODES)[number];

/**
 * The state after a claim is over, by its `run-end` or (`lease-over`) without one. `asked`: the strongest `run-stop` of
 * this claim. What a person asked for also holds when the computer never answered. `atLimit`: a step of this claim said
 * `stopped` and did not begin again, so a lost `run-end` never lifts a limit.
 */
export function afterClaim(how: (typeof p.RUN_END_OUTCOMES)[number] | "lease-over", asked: StopMode | null, atLimit: boolean): Exclude<RunState, "claimed"> {
  if (asked === "end" || how === "completed" || how === "failed" || how === "cancelled") return "ended";
  if (how === "stopped" || atLimit) return "limit";
  return how === "paused" || asked === "pause" ? "paused" : "offered";
}

export interface RunNow {
  state: RunState;
  /** A call outside without a known end, or with `unknown`, that no person resolved. Model calls never count. */
  unknownCall: boolean;
  /** The one computer chosen for it. null: any of the person's computers. */
  computerId: string | null;
  /** The newest point and the only one that has it; `computerId` null: the server. No message brings that one to a computer. */
  checkpoint: { checkpointId: string; computerId: string | null } | null;
  finishedSteps: { stepId: string; attempt: number }[];
  /** The only computer that has the results of the finished steps. null: the server has them, or there are none. */
  resultsOn: string | null;
  doneCalls: { callId: string; stepId: string; actionHash: string }[];
}
type From = { checkpointId: string | null } & Pick<RunNow, "finishedSteps" | "doneCalls">;
export type ClaimAnswer = { answer: "claimed"; goesOnFrom: From | null } | { answer: Refusal };

/** A new claim. The answer never depends on the offer the computer read. */
export function decideClaim(run: RunNow, computerId: string): ClaimAnswer {
  if (run.state === "claimed") return { answer: "taken" };
  if (run.state !== "offered") return { answer: run.state };
  if (run.unknownCall) return { answer: "unknown-call" };
  const { finishedSteps, doneCalls } = run;
  for (const only of [run.computerId, run.checkpoint?.computerId ?? null]) {
    if (only !== null && only !== computerId) return { answer: "other-computer" };
  }
  if (finishedSteps.length > 0 && run.resultsOn !== computerId) return { answer: "other-computer" };
  const point = run.checkpoint?.computerId ? run.checkpoint : null;
  const nothing = !point && finishedSteps.length + doneCalls.length === 0;
  return { answer: "claimed", goesOnFrom: nothing ? null : { checkpointId: point?.checkpointId ?? null, finishedSteps, doneCalls } };
}

// ---- messages of a claim --------------------------------------------------------------------------------------
/** live; stopping: `run-stop` was sent, whatever its mode; over: the lease ran out, or the claim or the run has ended. */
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

/** A message without a stored answer; `last` is the sequence of the last stored one, 0 before the first. `out-of-order` is never stored. */
export function decideOrder(last: number, sequence: number): "ack" | "out-of-order" | "conflict" {
  return sequence === last + 1 ? "ack" : sequence > last ? "out-of-order" : "conflict";
}

/** Whether `state` may follow `last` (`none`: nothing was said; for a call also what a person said) for one step attempt or one call. */
export function mayFollow(what: "step" | "call", last: string, state: string): boolean {
  const table: Record<string, readonly string[]> = what === "step" ? p.RUN_STEP_NEXT : p.RUN_CALL_NEXT;
  return Object.hasOwn(table, last) && table[last].includes(state);
}

/** Whether the step attempt it names fits; `last` is its last state. Ends and money are taken for every step. */
export function fitsStep(msg: Spoken, last: string): boolean {
  if (msg.type === "run-step") return mayFollow("step", last, msg.state ?? "");
  if (msg.type === "run-call" && msg.state === "started") return last === "running";
  if (msg.type === "run-card") return last === "running" || last === "waiting";
  return true;
}

/** `completed` is only taken when the newest attempt of every step of the run is completed. */
export function mayEndAs(outcome: string, steps: readonly string[]): boolean {
  return outcome !== "completed" || steps.every(state => state === "completed");
}

// ---- the start of a call --------------------------------------------------------------------------------------
type Call = Extract<ComputerMessage, { type: "run-call" }>;
export type CardState = keyof typeof p.RUN_CARD_NEXT;
export interface CardNow {
  stepId: string;
  actionHash: string | null;
  kind: string;
  amountMicros: number | null;
  /** used: a call has used its yes. */
  state: CardState;
  /** Since the decision, by the server's clock. null: no time is known. */
  decidedAgoMs: number | null;
  /** The person who decided may still do so. */
  deciderStands: boolean;
}

/** Whether `next` may follow for a card that is `state`. */
export function cardNext(state: CardState, next: string): boolean {
  return (p.RUN_CARD_NEXT[state] as readonly string[]).includes(next);
}

/** Whether a card allows this call now. The yes is used up together with the taken `started`. */
export function cardAllows(card: CardNow, call: Pick<Call, "stepId" | "actionHash" | "maxMicros">): boolean {
  if (card.actionHash === null || card.actionHash !== call.actionHash || card.stepId !== call.stepId) return false;
  if (!cardNext(card.state, "used")) return false;
  if (card.kind === "spend" && card.amountMicros !== null && (call.maxMicros === null || call.maxMicros > card.amountMicros)) return false;
  if (card.kind !== "spend" && call.maxMicros !== 0) return false;
  return card.deciderStands && card.decidedAgoMs !== null && card.decidedAgoMs >= 0 && card.decidedAgoMs < p.CARD_USE_MS;
}

/**
 * `started`, before the call is sent out. `card` null: the message names none, or none of this run. `roomMicros`: what the
 * money limits over the run leave now, every open call at its most; null: there is no money limit.
 */
export function decideStart(call: Pick<Call, "stepId" | "kind" | "outside" | "actionHash" | "maxMicros" | "cardId">, card: CardNow | null, roomMicros: number | null): "ack" | "no-approval" | "no-room" {
  // A tool that costs money, or may cost some, always has its card. Model calls run under the limits alone.
  if (call.cardId === null && call.kind === "tool" && call.maxMicros !== 0) return "no-approval";
  if (call.cardId !== null && (card === null || !cardAllows(card, call))) return "no-approval";
  if (roomMicros !== null && call.maxMicros !== 0 && (call.maxMicros === null || call.maxMicros > roomMicros)) return "no-room";
  return "ack";
}

/**
 * The end of a call; `last` is its last state, `none` when its `started` never came. unasked: it needed a `started` and had
 * none. It is taken all the same, because it has happened, and shown to the person as done without being asked.
 */
export function decideCallEnd(call: Pick<Call, "outside" | "maxMicros" | "cardId">, last: string, state: string): "ack" | "unasked" | "conflict" {
  if (!mayFollow("call", last, state)) return "conflict";
  return last === "none" && (call.outside || call.maxMicros !== 0 || call.cardId !== null) ? "unasked" : "ack";
}

/** What a call counts as used while it has no settlement. null: not known. */
export function countsAsUsed(maxMicros: number | null, resolved: "happened" | "did-not-happen" | null): number | null {
  return resolved === "did-not-happen" ? 0 : maxMicros;
}

// ---- money ----------------------------------------------------------------------------------------------------
type Settle = Extract<ComputerMessage, { type: "run-settle" }>;
export type Booking = Pick<Settle, "stepId" | "attempt" | "cardId" | "model" | "inputTokens" | "outputTokens" | "costMicros" | "basis">;
const SAME: readonly (keyof Booking)[] = ["stepId", "attempt", "cardId", "model", "inputTokens", "outputTokens", "costMicros", "basis"];

/**
 * A settlement for a `callId`. `call`: its `run-call`; without one the money is booked all the same and shown. correct: the real cost arrived later; it is written as a new line, the old one stays.
 * Only an unknown cost becomes known, and only a highest possible cost becomes the provider's.
 */
export function decideSettle(call: Pick<Call, "stepId" | "attempt" | "cardId"> | null, booked: Booking | null, next: Booking): "book" | "duplicate" | "correct" | "conflict" {
  if (call && (call.stepId !== next.stepId || call.attempt !== next.attempt || call.cardId !== next.cardId)) return "conflict";
  if (!booked) return "book";
  if (SAME.every(key => booked[key] === next[key])) return "duplicate";
  if (booked.stepId !== next.stepId || booked.attempt !== next.attempt || booked.cardId !== next.cardId || booked.model !== next.model) return "conflict";
  const later = booked.basis === "unknown" ? next.basis !== "unknown" : booked.basis === "worst-case" && next.basis === "provider";
  return later ? "correct" : "conflict";
}

// ---- cards ----------------------------------------------------------------------------------------------------
/** A decision that comes from another device than the computer that asked. */
export function mayDecide(card: { kind: string; hidden: boolean; state: CardState }, decision: "approved" | "rejected" | "answered"): boolean {
  if (!cardNext(card.state, decision)) return false;
  if (decision === "answered") return card.kind === "question";
  return decision === "rejected" || (card.kind !== "question" && !card.hidden);
}

/** `run-card-close`. `card` null: none of this run. A hidden card may be approved here: the person sees the whole text. */
export function decideClose(card: { kind: string; state: CardState } | null, reason: Extract<ComputerMessage, { type: "run-card-close" }>["reason"]): "ack" | "conflict" {
  if (!card || !cardNext(card.state, reason)) return "conflict";
  if (reason === "approved-here") return card.kind === "question" ? "conflict" : "ack";
  return reason === "answered-here" && card.kind !== "question" ? "conflict" : "ack";
}

// ---- going on -------------------------------------------------------------------------------------------------
export interface StoppedNow {
  /** Of a run that computers work on, or of a step of it. null: a chat, or work of the server. */
  state: RunState | null;
  /** null: the work is not stopped. */
  stop: Pick<WorkStop, "stopId" | "limit" | "scope" | "ownerId"> | null;
  /** The value of that limit now and what is used of it now. null: not known. */
  limitNow: number | null;
  usedNow: number | null;
  /** May this person raise it: for step, run and chat whoever may run the work, for the others an administrator. */
  mayRaise: boolean;
}
export type ContinueAnswer = { result: (typeof WORK_ANSWERS)[number]; limitNow: number | null; raise: { scope: string; ownerId: string | null; to: number } | null };

export function decideContinue(now: StoppedNow, c: Pick<ContinueCommand, "stopId" | "limit" | "scope" | "ownerId" | "seenLimit" | "newLimit">): ContinueAnswer {
  const say = (result: ContinueAnswer["result"], limitNow: number | null = null): ContinueAnswer => ({ result, limitNow, raise: null });
  const { stop } = now;
  if (!stop || stop.stopId !== c.stopId || stop.limit !== c.limit || stop.scope !== c.scope || stop.ownerId !== c.ownerId) return say("not-newest");
  // The step has stopped, but its claim lives on: the run stands at the limit only after that claim.
  if (now.state === "claimed") return say("too-early");
  if (c.limit !== "money") return say("accepted");
  if (c.newLimit !== null && !now.mayRaise) return say("not-allowed");
  // The limit was taken away meanwhile: there is room, but nothing left to raise.
  if (now.limitNow === null) return say(c.newLimit === null ? "accepted" : "not-newest");
  if (c.newLimit !== null && now.limitNow !== c.seenLimit) return say("limit-changed", now.limitNow);
  if (now.usedNow === null || (c.newLimit ?? now.limitNow) <= now.usedNow) return say("no-room");
  return { result: "accepted", limitNow: null, raise: c.newLimit === null ? null : { scope: c.scope, ownerId: c.ownerId, to: c.newLimit } };
}

/** `go-on`: lifts the one pause the person saw, never a limit, a later pause or an end. */
export function decideGoOn(now: { state: RunState; pauseId: string | null }, pauseId: string): "accepted" | "not-newest" {
  return now.state === "paused" && now.pauseId === pauseId ? "accepted" : "not-newest";
}

/** `resolve-call`: only for a call outside that has no known end and that no living claim works on. */
export function decideResolve(call: { outside: boolean; last: string }, claim: ClaimState): "accepted" | "not-newest" {
  return call.outside && (call.last === "unknown" || (call.last === "started" && claim === "over")) ? "accepted" : "not-newest";
}
