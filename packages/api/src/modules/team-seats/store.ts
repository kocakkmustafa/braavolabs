/**
 * EK4-04: who has a Team seat and how many seats were bought, kept without a table of its own: append-only rows in
 * activity_log, the pattern of lib/account-closure-ledger.ts.
 *
 * team_seats.revision  the whole assignment after one change, numbered, written under the tenant row lock
 * team_seats.capacity  bought seats of one subscription as its store said it; createdAt is the store's own time, so
 *                      a late delivery never replaces a newer answer
 *
 * Membership is never stored: every read takes the open accounts of the tenant and drops everybody else. Until the
 * first revision every member has a seat, in the order they joined.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { closedUserIds } from "../../lib/account-closure";
import { prisma, tenantTx } from "../../lib/db";
import { roleCan } from "../../lib/rbac";
import { lockTenantRow } from "../billing/entitlement-ledger.service";
import type { EntitlementSource } from "../billing/entitlement-reducer";
import { noPaymentGrace } from "../billing/payment-grace";
import { grantingTeamStreams, matchSeatEntitlement, payingStreams, teamSince, type SeatEntitlementMatch } from "./entitlement-match";
import { iapLedgerStreamId } from "../billing/entitlement-mapping";
import { refusesTestTeam } from "../billing/test-purchases";
import type { StripeIds } from "../billing/web-subscription-over";
import { localTeamSeats } from "./local";
import { isSingleSeatPurchase, seatPriceUsd, teamSeatsEnabled } from "./settings";

export type Tx = Prisma.TransactionClient;
export const REVISION_ACTION = "team_seats.revision";
export const CAPACITY_ACTION = "team_seats.capacity";

export interface SeatStream {
  source: EntitlementSource;
  streamId: string;
  /** Bought seats; null = the store never told us. */
  quantity: number | null;
  /** Apple only: the buyer, who always holds the first seat. */
  purchaserUserId: string | null;
  /** An App Store group purchase: its first seat is the buyer's and nobody else's. */
  group: boolean;
}
export interface SeatState {
  revision: number;
  members: { id: string; email: string; name: string | null; role: string }[];
  /** Everybody with a seat on record, first seat first. */
  assigned: string[];
  capacity: number | null;
  /** Members whose seat cannot be taken away. */
  purchasers: string[];
  streams: SeatStream[];
  /**
   * Pays for a plan now. "unrecorded": our other answers do not name it, because the ledger has no row of it or because
   * the money went back while the Stripe subscription still runs and bills again.
   */
  pays: "recorded" | "unrecorded" | null;
  /** The Stripe ids on record when our ledger names no running plan for them. Only Stripe can say whether they are over. */
  unnamedWeb: StripeIds | null;
  match: SeatEntitlementMatch;
}
export type SeatChange = { action: "assign" | "revoke"; userId: string };

export const digest = (...parts: (string | number)[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 40);
const record = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

async function lastRevision(tx: Tx, tenantId: string) {
  const row = await tx.activityLog.findFirst({
    where: { tenantId, action: REVISION_ACTION },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, details: true },
  });
  if (!row) return null;
  const { revision, assigned } = record(row.details);
  if (!Number.isSafeInteger(revision) || !Array.isArray(assigned)) throw new Error("Unreadable seat revision");
  return { revision: revision as number, assigned: assigned.map(String), createdAt: row.createdAt };
}

/** Newest store answer for one subscription. Two answers of the same second: the one written last. */
async function lastCapacity(tx: Tx, tenantId: string, source: string, streamId: string) {
  const rows = await tx.activityLog.findMany({
    where: { tenantId, action: CAPACITY_ACTION, resourceId: `${source}:${streamId}` },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { createdAt: true, details: true },
  });
  let best: { quantity: number; purchaserUserId: string | null; group: boolean; at: number; recordedAt: number } | null = null;
  for (const row of rows) {
    const d = record(row.details);
    if (!Number.isSafeInteger(d.quantity)) continue;
    const at = row.createdAt.getTime();
    const recordedAt = Number(d.recordedAt) || 0;
    if (!best || at > best.at || (at === best.at && recordedAt > best.recordedAt)) {
      best = { quantity: d.quantity as number, at, recordedAt, group: d.group === true,
        purchaserUserId: typeof d.purchaserUserId === "string" ? d.purchaserUserId : null };
    }
  }
  return best;
}

export async function loadSeats(tx: Tx, tenantId: string, now = new Date()): Promise<SeatState> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { plan: true, legacyPlan: true, stripeSubscriptionId: true, stripeCustomerId: true } });
  if (!tenant) throw new Error("Tenant not visible");
  const rows = await tx.entitlementEvent.findMany({
    where: { tenantId },
    select: {
      id: true, tenantId: true, source: true, streamId: true, sourceTimestamp: true,
      type: true, planTier: true, expiresAt: true, autoRenew: true, storeEnvironment: true,
    },
  });
  const mobile = (await tx.mobileSubscription.findMany({
    where: { tenantId },
    select: { provider: true, originalTransactionId: true, startedAt: true, expiresAt: true, status: true, storeEnvironment: true },
  })).map(m => ({ ...m, streamId: iapLedgerStreamId(m.provider as EntitlementSource, m.originalTransactionId) }));
  const closed = new Set(await closedUserIds(tx, tenantId));
  const members = (await tx.user.findMany({
    where: { tenantId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, email: true, name: true, role: true },
  })).filter(m => !closed.has(m.id));
  const open = new Set(members.map(m => m.id));

  const streams: SeatStream[] = [];
  for (const { source, streamId } of grantingTeamStreams(tenantId, rows, now)) {
    const last = await lastCapacity(tx, tenantId, source, streamId);
    // Google Play sells no seat numbers and never tells one, so the rule for single purchases is applied here.
    const single = source === "google" &&
      isSingleSeatPurchase(teamSince(rows, source, streamId, mobile.find(m => m.streamId === streamId)?.startedAt ?? null));
    streams.push({ source, streamId, quantity: last?.quantity ?? (single ? 1 : null), purchaserUserId: last?.purchaserUserId ?? null, group: last?.group ?? false });
  }
  // One subscription we cannot count makes the whole number unknown: nobody loses a seat for a gap in our records.
  const capacity = streams.length === 0 || streams.some(s => s.quantity === null) ? null
    : streams.reduce((sum, s) => sum + Math.max(0, s.quantity! - (ownerless(s, open) ? 1 : 0)), 0);
  const buyers = (of: SeatStream[]) => of.flatMap(s => s.purchaserUserId && open.has(s.purchaserUserId) ? [s.purchaserUserId] : []);
  // Only Apple's group purchase ties its first seat to the buyer. An ordinary purchase starts with the buyer, who may pass it on.
  const purchasers = [...new Set(buyers(streams.filter(s => s.group)))];

  const last = await lastRevision(tx, tenantId);
  const kept = (last ? last.assigned : [...buyers(streams), ...members.map(m => m.id)]).filter(id => open.has(id));
  const assigned = [...new Set([...purchasers, ...kept])];
  const paying = payingStreams(tenantId, rows, now);
  const { stripeSubscriptionId, stripeCustomerId } = tenant;
  const unnamedWeb = stripeSubscriptionId !== null && !paying.includes(stripeSubscriptionId) ? { stripeSubscriptionId, stripeCustomerId } : null;
  const unrecorded = unnamedWeb !== null || unnamedPlan(tenantId, tenant, rows, mobile, now);
  return {
    revision: last?.revision ?? 0, members, assigned, capacity, purchasers, streams,
    pays: unrecorded ? "unrecorded" : paying.length ? "recorded" : null,
    unnamedWeb,
    match: matchSeatEntitlement({ tenantId, rows, persistedPlan: tenant.plan, capacity, assigned, now, seatPriceUsd: seatPriceUsd() }),
  };
}

/** A plan from before our records, or a running store purchase the ledger has no row of. */
export function unnamedPlan(
  tenantId: string, tenant: { plan: string; legacyPlan: string | null }, rows: readonly { streamId: string }[],
  mobile: readonly { streamId: string; status: string; expiresAt: Date; storeEnvironment: string | null }[], now: Date,
): boolean {
  // Workspaces that were free before the plans changed stand at MANUAL_REVIEW too; only legacyPlan tells them apart.
  const free = tenant.plan === "FREE" || (tenant.plan === "MANUAL_REVIEW" && (tenant.legacyPlan ?? "FREE") === "FREE");
  return (rows.length === 0 && !free)
    // In grace the paid period is already over; with NO_PAYMENT_GRACE such a purchase pays for nothing now.
    || mobile.some(m => ((m.status === "in_grace_period" && !noPaymentGrace()) || (m.status === "active" && m.expiresAt > now))
      && !rows.some(r => r.streamId === m.streamId) && !refusesTestTeam(tenantId, m.storeEnvironment));
}

/** Apple keeps the first seat of a group purchase for the buyer. Once the buyer has left, nobody can use that seat. */
const ownerless = (s: SeatStream, open: ReadonlySet<string>) =>
  s.group && !(s.purchaserUserId && open.has(s.purchaserUserId));

export const readSeats = (tenantId: string, now?: Date) => tenantTx(tx => loadSeats(tx, tenantId, now));

/** The caller holds the tenant row lock. */
export async function writeRevision(
  tx: Tx, tenantId: string,
  next: { assigned: readonly string[]; actor: string; reason: string; changes: readonly SeatChange[] },
): Promise<number> {
  const last = await lastRevision(tx, tenantId);
  const revision = (last?.revision ?? 0) + 1;
  await tx.activityLog.create({ data: {
    id: `seatrev_${digest(tenantId, revision)}`,
    tenantId, actor: next.actor, action: REVISION_ACTION, resource: "tenant", resourceId: tenantId,
    details: { revision, assigned: [...next.assigned], reason: next.reason, changes: next.changes.map(c => ({ ...c })) },
    // Strictly after the previous one, whatever the clocks of two servers say.
    createdAt: new Date(Math.max(Date.now(), (last?.createdAt.getTime() ?? 0) + 1)),
  } });
  return revision;
}

export type ChangeResult = "applied" | "unchanged" | "stale" | "forbidden" | "not-member" | "full" | "purchaser" | "term" | "capacity-unknown";

export async function changeSeats(
  actor: { tenantId: string; userId: string }, expected: number, changes: readonly SeatChange[],
): Promise<{ result: ChangeResult; state: SeatState }> {
  const { tenantId, userId } = actor;
  return tenantTx(async tx => {
    await lockTenantRow(tx, tenantId);
    const state = await loadSeats(tx, tenantId);
    const seats = localTeamSeats(
      tenantId, state.capacity ?? state.members.length,
      // The role is read here, not taken from the session: a demoted manager changes nothing.
      state.members.map(m => ({ tenantId, userId: m.id, canManageSeats: roleCan(m.role as never, "billing:seats") })),
      { revision: state.revision, assigned: state.assigned },
    );
    const result = seats.apply({ tenantId, userId }, expected, changes);
    if (result === "invalid") throw new Error("Invalid seat change");
    if (result !== "applied") return { result, state };
    const { assigned } = seats.snapshot();
    if (state.purchasers.some(id => !assigned.includes(id))) return { result: "purchaser", state };
    if (assigned.some(id => !state.assigned.includes(id))) {
      if (state.match.state !== "team-active" && state.match.state !== "team-ending") return { result: "term", state };
      if (state.capacity === null) return { result: "capacity-unknown", state };
    }
    await writeRevision(tx, tenantId, { assigned, actor: userId, reason: "manager", changes });
    return { result: "applied", state: await loadSeats(tx, tenantId) };
  });
}

/**
 * A member's account was closed or deleted. The seat is free at once because every read checks membership; the
 * revision makes it final, so a reopened account does not take the seat back. The caller holds the tenant row lock.
 */
export async function memberLeft(tx: Tx, tenantId: string, userId: string): Promise<void> {
  if (!teamSeatsEnabled()) return;
  const last = await lastRevision(tx, tenantId);
  if (!last?.assigned.includes(userId)) return;
  await writeRevision(tx, tenantId, {
    assigned: last.assigned.filter(id => id !== userId), actor: "system", reason: "member_left",
    changes: [{ action: "revoke", userId }],
  });
}

export async function recordCapacity(input: {
  tenantId: string; source: EntitlementSource; streamId: string; quantity: number;
  /** When the store said it. */
  at: Date;
  /** The store's own delivery id, or one per read: a repeated delivery writes nothing. */
  eventId: string;
  /** Apple only: everybody who proved this purchase with a login, earliest first. */
  provenBy?: readonly string[];
  group?: boolean;
  /** A payment is open: fewer seats count, more only once they are paid. */
  unpaid?: boolean;
}): Promise<void> {
  const { tenantId, source, streamId, quantity, at, eventId } = input;
  if (!Number.isSafeInteger(quantity) || quantity < 0 || Number.isNaN(at.getTime())) throw new Error("Invalid seat quantity");
  await tenantTx(async tx => {
    await lockTenantRow(tx, tenantId);
    if (input.unpaid && quantity >= ((await lastCapacity(tx, tenantId, source, streamId))?.quantity ?? 0)) return;
    let purchaserUserId: string | null = null;
    if (source === "apple") {
      const known = (await lastCapacity(tx, tenantId, source, streamId))?.purchaserUserId ?? null;
      // The buyer stays the buyer; only when that account is gone does the next person who proved the purchase take over.
      const candidates = [...(known ? [known] : []), ...(input.provenBy ?? [])];
      const here = new Set((await tx.user.findMany({ where: { tenantId, id: { in: candidates } }, select: { id: true } })).map(u => u.id));
      purchaserUserId = candidates.find(id => here.has(id)) ?? known;
    }
    await tx.activityLog.createMany({
      data: [{
        id: `seatcap_${digest(tenantId, source, streamId, eventId)}`,
        tenantId, actor: source, action: CAPACITY_ACTION, resource: "tenant", resourceId: `${source}:${streamId}`,
        details: { quantity, recordedAt: Date.now(), ...(input.group ? { group: true } : {}), ...(purchaserUserId ? { purchaserUserId } : {}) },
        createdAt: at,
      }],
      skipDuplicates: true,
    });
  });
}

/**
 * Did money of this Stripe subscription go back after this period began? Then only the next period can give Team again.
 * `periodStart` null: the event did not say when the period began, so after a refund nothing proves that it is a new one.
 */
export async function teamPeriodPaidBack(tenantId: string, streamId: string, periodStart: Date | null): Promise<boolean> {
  const refund = await tenantTx(tx => tx.entitlementEvent.findFirst({
    where: { tenantId, source: "stripe", streamId, type: "refund", NOT: { sourceEventId: { endsWith: TAKEN_BACK } } },
    orderBy: { sourceTimestamp: "desc" }, select: { sourceTimestamp: true },
  }));
  return refund !== null && !(periodStart !== null && periodStart >= refund.sourceTimestamp);
}

/** Our own refund row that ends a renewal stored before its refund arrived. Its time is the renewal's, not the refund's. */
export const TAKEN_BACK = ":taken-back";

/** Team renewals of this subscription that Stripe dated in the second of the refund or later, the newest first. */
export const renewalsSince = (tenantId: string, streamId: string, refundedAt: Date) =>
  tenantTx(tx => tx.entitlementEvent.findMany({
    where: { tenantId, source: "stripe", streamId, type: "renewal", planTier: "TEAM", sourceTimestamp: { gte: refundedAt } },
    orderBy: { sourceTimestamp: "desc" }, select: { sourceEventId: true, sourceTimestamp: true },
  }));

/** Seats a new Team checkout asks for: open accounts only, at least one. */
export async function openMemberCount(tenantId: string): Promise<number> {
  const closed = await closedUserIds(prisma as never, tenantId);
  return Math.max(1, await prisma.user.count({ where: { tenantId, id: { notIn: closed } } }));
}
