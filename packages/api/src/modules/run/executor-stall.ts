import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { grantClockIn } from "../approval/grant-clock";
import { scoped } from "./execution-assignment";
import { uuidSchema, type Actor } from "./executor-contract";
import { executorContractEnabled } from "./executor-dispatch";

// BRA-456 BIL-01 p: the platform stall event for the desktop stuck-state
// alert (desktop #203) and any other session of the same owner (the paired
// phone). OFF unless COMPUTER_STALL_EVENTS and the executor contract are on.
// Read only: every stall is derived from server facts the executor contract
// already keeps (assignment lease, ended flag, dispatched effect, settlement,
// credential revocation), for the authenticated owner only. Nothing here is
// permission to retry, settle or abandon; the client acts only through the
// existing executor routes. Contract: docs/computer-stall-events.md.
export const stallEventsEnabled = () => executorContractEnabled() && process.env.COMPUTER_STALL_EVENTS === "true";

// A supervised computer turn never lives longer than 60 s from capture
// (computer-step.ts preview cap and the consume horizon), so an effect still
// unsettled 60 s after dispatch while its computer keeps heartbeating is overdue.
export const TURN_OVERDUE_MS = 60_000;
// Suggested client poll interval; the 15 s assignment lease is the finest
// server signal, so polling faster than this learns nothing new.
export const STALL_POLL_MS = 5_000;
const LIMIT = 32;

export type StallKind = "takeover_unsettled" | "return_unsettled" | "turn_overdue" | "computer_silent";
// The desktop pane's own StallKind (desktop src/computer-pane.ts, #203).
const desktopKind = { takeover_unsettled: "take", return_unsettled: "return", turn_overdue: "agent", computer_silent: "driver" } as const;

export type StallEvent = {
  id: string; kind: StallKind; desktopKind: (typeof desktopKind)[StallKind]; since: string;
  runId: string; stepId: string; attempt: string; assignmentId: string; computerId: string;
  effectId: string | null; effectHash: string | null;
};

type Tx = Prisma.TransactionClient;
type Assignment = { id: string; runId: string; stepId: string; attempt: Date; computerId: string; ended: boolean; expiresAt: Date };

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
    effectId, effectHash: effect?.effectHash ?? null };
}

// Classification of one unsettled (unknown) effect, first match wins:
//   credential revoked                      -> takeover_unsettled (the owner took the computer away mid-effect)
//   assignment ended without a settlement   -> return_unsettled   (the computer handed the attempt back unsettled)
//   lease lapsed                            -> computer_silent    (the computer stopped heartbeating mid-effect)
//   dispatched at least TURN_OVERDUE_MS ago -> turn_overdue       (heartbeating, but the turn never finished)
// An unknown effect blocks its step until settled or abandoned, so these
// stay reported, whatever the step's state, until the owner abandons it.
export function classifyEffect(actor: Actor, now: Date, e: { id: string; effectHash: string; dispatchedAt: Date },
  a: Assignment, revokedAt: Date | null): StallEvent | null {
  if (revokedAt) return event(actor, "takeover_unsettled", revokedAt, a, e);
  if (a.ended) return event(actor, "return_unsettled", e.dispatchedAt, a, e);
  if (a.expiresAt.getTime() <= now.getTime()) return event(actor, "computer_silent", a.expiresAt, a, e);
  const overdue = e.dispatchedAt.getTime() + TURN_OVERDUE_MS;
  return overdue <= now.getTime() ? event(actor, "turn_overdue", new Date(overdue), a, e) : null;
}

const assignmentSelect = { id: true, runId: true, stepId: true, attempt: true, computerId: true, ended: true, expiresAt: true } as const;

async function stallsIn(tx: Tx, actor: Actor, computerId?: string) {
  const { tenantId, userId } = actor;
  const now = await grantClockIn(tx);
  const owner = { tenantId, userId, ...(computerId ? { computerId } : {}) };
  // 1. Dispatched effects still unknown (settled and abandoned rows carry settledAt).
  const effects = await tx.executionEffect.findMany({
    where: { tenantId, settledAt: null, assignment: owner },
    select: { id: true, effectHash: true, dispatchedAt: true, assignment: { select: assignmentSelect } },
    orderBy: [{ dispatchedAt: "desc" }, { id: "asc" }], take: LIMIT,
  });
  // 2. Acknowledged, never ended, lease lapsed, nothing dispatched, while the
  // exact attempt is still the step's running one: the worker is waiting on a
  // computer that went silent. Superseded or finished attempts are not stalls.
  const silent = await tx.executionAssignment.findMany({
    where: { ...owner, ended: false, sequence: { gt: 0 }, expiresAt: { lte: now }, effect: { is: null },
      step: { status: "RUNNING", completedAt: null, run: { tenantId, ownerUserId: userId, status: "RUNNING" } } },
    select: { ...assignmentSelect, step: { select: { startedAt: true } } },
    orderBy: [{ expiresAt: "desc" }, { id: "asc" }], take: LIMIT,
  });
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
  return { observedAt: now.toISOString(), pollMs: STALL_POLL_MS, stalls: out };
}

// The owner's current stalls, optionally only for one of their computers.
// null while off or for a malformed computer id.
export async function readStalls(actor: Actor, computerId?: string) {
  if (!stallEventsEnabled() || !actor?.tenantId || !actor.userId) return null;
  if (computerId !== undefined && !uuidSchema.safeParse(computerId).success) return null;
  return scoped(actor.tenantId, tx => stallsIn(tx, actor, computerId));
}
