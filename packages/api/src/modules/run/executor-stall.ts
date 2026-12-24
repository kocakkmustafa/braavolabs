import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { grantClockIn } from "../approval/grant-clock";
import { scoped, type EndedReason } from "./execution-assignment";
import { uuidSchema, type Actor } from "./executor-contract";
import { executorContractEnabled } from "./executor-dispatch";
import { waits } from "./executor-worker";

// BRA-456 BIL-01 p: the platform stall event for the desktop stuck-state
// alert (desktop #203) and any other session of the same owner (the paired
// phone). OFF unless COMPUTER_STALL_EVENTS and the executor contract are on.
// Read only: every stall is derived from server facts the executor contract
// already keeps (assignment lease, ended flag, dispatched effect, settlement,
// credential revocation), for the authenticated owner only. Nothing here is
// permission to retry, settle or abandon; the client acts only through the
// existing executor routes. Contract: docs/computer-stall-events.md.
export const stallEventsEnabled = () => executorContractEnabled() && process.env.COMPUTER_STALL_EVENTS === "true";

// An effect still unsettled once the worker's own settlement wait is over
// (EXECUTOR_SETTLE_WAIT_MS, default and cap 10 min, executor-worker.ts) is
// overdue: by then the worker has given up on it. A computer step may
// legitimately run that long, and with EXECUTION_GRANTS the wait includes
// the owner's own phone approval, so no shorter bound is safe.
export const turnOverdueMs = () => waits().settleMs;
// Suggested client poll interval; the 15 s assignment lease is the finest
// server signal, so polling faster than this learns nothing new.
export const STALL_POLL_MS = 5_000;
export const STALL_LIMIT = 32;
const LIMIT = STALL_LIMIT;

export type StallKind = "takeover_unsettled" | "return_unsettled" | "turn_overdue" | "computer_silent";
// The desktop pane's own StallKind (desktop src/computer-pane.ts, #203).
const desktopKind = { takeover_unsettled: "take", return_unsettled: "return", turn_overdue: "agent", computer_silent: "driver" } as const;

export type StallEvent = {
  id: string; kind: StallKind; desktopKind: (typeof desktopKind)[StallKind]; since: string;
  runId: string; stepId: string; attempt: string; assignmentId: string; computerId: string;
  effectId: string | null; effectHash: string | null;
  // Why the assignment ended; null while it is live, or when no reason was recorded.
  endedReason: EndedReason | null;
  // The owner may abandon this effect now (POST /effects/:effectId/abandon):
  // only once its assignment ended or its computer was revoked.
  abandonable: boolean;
};

type Tx = Prisma.TransactionClient;
type Assignment = { id: string; runId: string; stepId: string; attempt: Date; computerId: string; ended: boolean; endedReason?: string | null; expiresAt: Date };

// Stable per (owner, kind, assignment, effect): the same condition keeps its
// id across polls, so a client raises once and clears when the id is gone.
// A change of kind (for example silent, then handed back) is a new id.
export function stallId(actor: Actor, kind: StallKind, assignmentId: string, effectId: string | null) {
  return createHash("sha256").update(JSON.stringify(["braavo.computer-stall", 1, actor.tenantId, actor.userId, kind,
    assignmentId, effectId ?? ""]), "utf8").digest("hex").slice(0, 32);
}

function event(actor: Actor, kind: StallKind, since: Date, a: Assignment, effect?: { id: string; effectHash: string }): StallEvent {
  const effectId = effect?.id ?? null;
  return { id: stallId(actor, kind, a.id, effectId), kind, desktopKind: desktopKind[kind], since: since.toISOString(),
    runId: a.runId, stepId: a.stepId, attempt: a.attempt.toISOString(), assignmentId: a.id, computerId: a.computerId,
    effectId, effectHash: effect?.effectHash ?? null, endedReason: (a.ended && a.endedReason as EndedReason) || null,
    abandonable: effectId !== null && (kind === "takeover_unsettled" || kind === "return_unsettled") };
}

// Classification of one unsettled (unknown) effect, first match wins:
//   credential revoked                      -> takeover_unsettled (the owner took the computer away; effect unknown)
//   assignment ended without a settlement   -> return_unsettled   (the attempt left the computer unsettled: its
//                                              own `end`, or the run or step changed: cancel, failure, retry)
//   lease lapsed                            -> computer_silent    (the computer stopped heartbeating mid-effect)
//   dispatched at least turnOverdueMs() ago -> turn_overdue       (heartbeating, but never settled in time)
// An unknown effect blocks its step until settled or abandoned, so these
// stay reported, whatever the step's state, until the owner abandons it.
export function classifyEffect(actor: Actor, now: Date, e: { id: string; effectHash: string; dispatchedAt: Date },
  a: Assignment, revokedAt: Date | null): StallEvent | null {
  if (revokedAt) return event(actor, "takeover_unsettled", revokedAt, a, e);
  if (a.ended) return event(actor, "return_unsettled", e.dispatchedAt, a, e);
  if (a.expiresAt.getTime() <= now.getTime()) return event(actor, "computer_silent", a.expiresAt, a, e);
  const overdue = e.dispatchedAt.getTime() + turnOverdueMs();
  return overdue <= now.getTime() ? event(actor, "turn_overdue", new Date(overdue), a, e) : null;
}

const assignmentSelect = { id: true, runId: true, stepId: true, attempt: true, computerId: true, ended: true, endedReason: true, expiresAt: true } as const;

async function stallsIn(tx: Tx, actor: Actor, computerId?: string) {
  const { tenantId, userId } = actor;
  const now = await grantClockIn(tx);
  const owner = { tenantId, userId, ...(computerId ? { computerId } : {}) };
  // 1. Dispatched effects still unknown (settled and abandoned rows carry
  // settledAt) that are already stalled: ended (revocation also ends every
  // live assignment), lease lapsed, or overdue. Filtered before the limit so
  // fresh effects never push a real stall out of the answer.
  const effects = await tx.executionEffect.findMany({
    where: { tenantId, settledAt: null, assignment: owner, OR: [
      { assignment: { ended: true } }, { assignment: { expiresAt: { lte: now } } },
      { dispatchedAt: { lte: new Date(now.getTime() - turnOverdueMs()) } },
    ] },
    select: { id: true, effectHash: true, dispatchedAt: true, assignment: { select: assignmentSelect } },
    orderBy: [{ dispatchedAt: "desc" }, { id: "asc" }], take: LIMIT + 1,
  });
  // 2. Claimed (acknowledged or not), never ended, lease lapsed, nothing
  // dispatched, while the exact attempt is still the step's running one: the
  // worker is waiting on a computer that went silent. Superseded or finished
  // attempts are not stalls.
  const silent = await tx.executionAssignment.findMany({
    where: { ...owner, ended: false, expiresAt: { lte: now }, effect: { is: null },
      step: { status: "RUNNING", completedAt: null, run: { tenantId, ownerUserId: userId, status: "RUNNING" } } },
    select: { ...assignmentSelect, step: { select: { startedAt: true } } },
    orderBy: [{ expiresAt: "desc" }, { id: "asc" }], take: LIMIT + 1,
  });
  // Never silently cut: a client must not clear an alert because of the limit.
  const truncated = effects.length > LIMIT || silent.length > LIMIT;
  effects.splice(LIMIT);
  silent.splice(LIMIT);
  const computers = [...new Set([...effects.map(e => e.assignment.computerId), ...silent.map(a => a.computerId)])];
  const credentials = computers.length === 0 ? [] : await tx.executorCredential.findMany({
    where: { tenantId, userId, computerId: { in: computers } }, select: { computerId: true, revokedAt: true },
  });
  const revoked = new Map(credentials.map(c => [c.computerId, c.revokedAt]));
  const out: StallEvent[] = [];
  for (const e of effects) {
    const s = classifyEffect(actor, now, e, e.assignment, revoked.get(e.assignment.computerId) ?? null);
    if (s) out.push(s);
  }
  for (const a of silent) {
    if (a.step.startedAt?.getTime() !== a.attempt.getTime()) continue;
    const revokedAt = revoked.get(a.computerId) ?? null;
    // Revocation ends every live assignment, so this is only a race window.
    out.push(revokedAt ? event(actor, "takeover_unsettled", revokedAt, a) : event(actor, "computer_silent", a.expiresAt, a));
  }
  return { observedAt: now.toISOString(), pollMs: STALL_POLL_MS, truncated, stalls: out };
}

// The owner's current stalls, optionally only for one of their computers.
// null while off or for a malformed computer id.
export async function readStalls(actor: Actor, computerId?: string) {
  if (!stallEventsEnabled() || !actor?.tenantId || !actor.userId) return null;
  if (computerId !== undefined && !uuidSchema.safeParse(computerId).success) return null;
  return scoped(actor.tenantId, tx => stallsIn(tx, actor, computerId));
}
