import { normalizePlanForEntitlement, PLAN_PRICING } from "@ai-company-os/core";
import { tenantTx } from "../../lib/db";
import { currentTenantContext } from "../../lib/tenant-context";
import {
  combineStreams,
  foldStream,
  resolveEntitlement,
  type EntitlementEvent,
  type EntitlementEventType,
  type EntitlementSource,
  type StreamState,
} from "../billing/entitlement-reducer";

/**
 * EK4-04 (BRA-376): match Team seats to the subscription term and the
 * tenant's past entitlements. Read-only: it never writes a plan, a seat, a
 * price or a store record. The entitlement comes from the same ledger fold
 * the paid gates use (entitlement-reducer.ts); seat capacity is supplied by
 * the caller and never inferred from price or a client purchase claim.
 * See entitlement-match.md.
 */

export type SeatTermState =
  | "team-active" // paid Team term, renews
  | "team-ending" // paid Team term, auto-renew off: seats work until endsAt
  | "team-grace" // provider retrying payment: existing seats kept, no new ones
  | "team-legacy" // no ledger history, historical plan maps to Team: no verified term
  | "not-team"; // no Team entitlement now: every seat suspended (never deleted)

export interface LedgerRow {
  id: string;
  tenantId: string;
  source: string;
  streamId: string;
  sourceTimestamp: Date;
  type: string;
  planTier: string | null;
  expiresAt: Date | null;
  autoRenew: boolean;
}

export interface SeatEntitlementInput {
  tenantId: string;
  /** The tenant's whole entitlement ledger history (all sources, all streams). */
  rows: readonly LedgerRow[];
  /** tenant.plan, used only when the ledger is empty (tenants that predate it). */
  persistedPlan: string | null;
  /** Trusted seat capacity from the caller. Never derived from price. */
  capacity: number;
  /** Current seat holders in assignment order (e.g. localTeamSeats().snapshot().assigned). */
  assigned: readonly string[];
  now: Date;
}

export interface SeatEntitlementMatch {
  state: SeatTermState;
  tier: "INDIVIDUAL" | "TEAM" | "MANUAL_REVIEW";
  /** The governing subscription term; null without a verified ledger stream. */
  term: { source: EntitlementSource; streamId: string; endsAt: Date | null; renews: boolean } | null;
  /** Whether a seat manager may add seats right now. */
  canAssign: boolean;
  /** Seats that work now, earliest assignment first, at most `capacity`. */
  active: string[];
  /** Seats kept on record but not usable (over capacity or no Team entitlement). */
  suspended: string[];
  /** Display estimate only (existing catalog figure); never a charge or a price change. */
  monthlyUsdEstimate: number;
  past: { streams: number; endedStreams: number; legacyPlanMapped: boolean };
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.trim() === id;
}

function toEvent(tenantId: string, row: LedgerRow): EntitlementEvent {
  if (row.tenantId !== tenantId) throw new Error("Entitlement row of another tenant");
  // Unknown source or type values are passed through exactly as the paid gate
  // (entitlement-ledger.service.ts projectRows) does: foldStream ignores an
  // unknown type, so this read never disagrees with or fails where the gate works.
  return {
    id: row.id,
    source: row.source as EntitlementSource,
    streamId: row.streamId,
    sourceTimestamp: row.sourceTimestamp,
    type: row.type as EntitlementEventType,
    planTier: row.planTier,
    expiresAt: row.expiresAt,
    autoRenew: row.autoRenew,
  };
}

/** Pure: same inputs, same answer. Throws on malformed or foreign input. */
export function matchSeatEntitlement(input: SeatEntitlementInput): SeatEntitlementMatch {
  const { tenantId, capacity, assigned, now } = input;
  if (!validId(tenantId) || !Number.isSafeInteger(capacity) || capacity < 0) {
    throw new Error("Invalid team capacity or tenant");
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("Invalid time");
  const seen = new Set<string>();
  for (const userId of assigned) {
    if (!validId(userId) || seen.has(userId)) throw new Error("Invalid seat assignment");
    seen.add(userId);
  }

  const byStream = new Map<string, EntitlementEvent[]>();
  for (const row of input.rows) {
    const event = toEvent(tenantId, row);
    const key = `${event.source}\0${event.streamId}`;
    const list = byStream.get(key);
    if (list) list.push(event);
    else byStream.set(key, [event]);
  }
  const streams = [...byStream.values()]
    .map(events => foldStream(events))
    .filter((s): s is StreamState => s !== null);

  let tier: SeatEntitlementMatch["tier"];
  let winner: StreamState | null = null;
  let legacyPlanMapped = false;
  if (streams.length > 0) {
    // Ledger history is authoritative once it exists (same rule as getEffectivePlan).
    winner = combineStreams(streams, now);
    tier = resolveEntitlement(winner, now) as SeatEntitlementMatch["tier"];
  } else {
    tier = normalizePlanForEntitlement(input.persistedPlan);
    legacyPlanMapped = input.persistedPlan !== null && input.persistedPlan !== tier;
  }

  const renews = streams.some(s => s.autoRenew && resolveEntitlement(s, now) === "TEAM");
  let state: SeatTermState;
  if (tier !== "TEAM") state = "not-team";
  else if (!winner) state = "team-legacy";
  else if (winner.status === "in_grace_period") state = "team-grace";
  // Any Team stream still granting and renewing means the Team term continues,
  // even when a cancelled stream with a later end date governs the gate.
  else if (!renews) state = "team-ending";
  else state = "team-active";

  const usable = state === "not-team" ? 0 : capacity;
  const active = assigned.slice(0, usable);
  const suspended = assigned.slice(usable);

  return {
    state,
    tier,
    term: winner && tier === "TEAM"
      ? { source: winner.source, streamId: winner.streamId, endsAt: winner.expiresAt, renews }
      : null,
    canAssign: (state === "team-active" || state === "team-ending") && active.length < capacity,
    active,
    suspended,
    monthlyUsdEstimate: state === "not-team" ? 0 : active.length * PLAN_PRICING.TEAM.monthlyUsd,
    past: {
      streams: streams.length,
      endedStreams: streams.filter(s => s.status === "refunded" || s.status === "revoked").length,
      legacyPlanMapped,
    },
  };
}

/**
 * Read the tenant's ledger and plan baseline in one RLS-bound transaction and
 * match them to the given seats. The caller must already run in this tenant's
 * request context; a different or missing tenant context is refused.
 */
export async function readSeatEntitlement(
  tenantId: string,
  seats: { capacity: number; assigned: readonly string[] },
  now = new Date(),
): Promise<SeatEntitlementMatch> {
  const context = currentTenantContext();
  if (context?.kind !== "tenant" || context.tenantId !== tenantId) {
    throw new Error("Seat entitlement read requires this tenant's context");
  }
  const { tenant, rows } = await tenantTx(async tx => ({
    tenant: await tx.tenant.findUnique({ where: { id: tenantId }, select: { plan: true } }),
    rows: await tx.entitlementEvent.findMany({
      where: { tenantId },
      select: {
        id: true, tenantId: true, source: true, streamId: true, sourceTimestamp: true,
        type: true, planTier: true, expiresAt: true, autoRenew: true,
      },
    }),
  }));
  if (!tenant) throw new Error("Tenant not visible");
  return matchSeatEntitlement({
    tenantId, rows, persistedPlan: tenant.plan, capacity: seats.capacity, assigned: seats.assigned, now,
  });
}
