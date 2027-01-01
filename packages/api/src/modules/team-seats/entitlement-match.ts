import { normalizePlanForEntitlement } from "@ai-company-os/core";
import { tenantTx } from "../../lib/db";
import { currentTenantContext } from "../../lib/tenant-context";
import { noPaymentGrace } from "../billing/payment-grace";
import { countedRows } from "../billing/test-purchases";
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
  | "team-grace" // provider retrying payment: existing seats kept, no new ones (never with NO_PAYMENT_GRACE)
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
  /** Where the store says the purchase was made; absent or null = not recorded. */
  storeEnvironment?: string | null;
}

export interface SeatEntitlementInput {
  tenantId: string;
  /** The tenant's whole entitlement ledger history (all sources, all streams). */
  rows: readonly LedgerRow[];
  /** tenant.plan, used only when the ledger is empty (tenants that predate it). */
  persistedPlan: string | null;
  /**
   * Trusted seat capacity from the caller, never derived from price. null = nobody told us how many seats were
   * bought: then nobody loses a seat and nobody can be given one.
   */
  capacity: number | null;
  /** Current seat holders in assignment order (e.g. localTeamSeats().snapshot().assigned). */
  assigned: readonly string[];
  now: Date;
  /** Monthly price of one seat (a setting without a default); null or absent = no estimate. */
  seatPriceUsd?: number | null;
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
  /** Display estimate only, never a charge or a price change; null without a configured seat price. */
  monthlyUsdEstimate: number | null;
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

function foldRows(tenantId: string, rows: readonly LedgerRow[]): StreamState[] {
  const byStream = new Map<string, EntitlementEvent[]>();
  for (const row of countedRows(tenantId, rows)) {
    const event = toEvent(tenantId, row);
    const key = `${event.source}\0${event.streamId}`;
    const list = byStream.get(key);
    if (list) list.push(event);
    else byStream.set(key, [event]);
  }
  return [...byStream.values()]
    .map(events => foldStream(events, noPaymentGrace()))
    .filter((s): s is StreamState => s !== null);
}

/** The subscriptions that grant Team right now: the ones whose bought seats count. */
export function grantingTeamStreams(tenantId: string, rows: readonly LedgerRow[], now: Date) {
  return foldRows(tenantId, rows)
    .filter(s => resolveEntitlement(s, now) === "TEAM")
    .map(({ source, streamId }) => ({ source, streamId }));
}

/** The subscriptions that pay for a plan now, also for one only support can place. */
export function payingStreams(tenantId: string, rows: readonly LedgerRow[], now: Date): string[] {
  return foldRows(tenantId, rows).filter(s => s.planTier !== null &&
    (s.status === "in_grace_period" || (s.status === "active" && (!s.expiresAt || s.expiresAt > now)))).map(s => s.streamId);
}

/**
 * Since when this subscription is Team; null = nobody can say. Our first Team row can be much younger than the purchase
 * (a restore writes it "now"), so the store's own day of purchase decides. That day is the start of the whole chain,
 * which is too early when somebody moved up from Individual: only then, proven by an earlier row, our row decides.
 */
export function teamSince(rows: readonly LedgerRow[], source: string, streamId: string, purchasedAt: Date | null): Date | null {
  const planRows = rows.filter(r => r.source === source && r.streamId === streamId && r.planTier)
    .map(r => ({ at: r.sourceTimestamp.getTime(), plan: normalizePlanForEntitlement(r.planTier) }));
  const first = Math.min(...planRows.filter(r => r.plan === "TEAM").map(r => r.at));
  if (!Number.isFinite(first)) return null;
  if (planRows.some(r => r.plan === "INDIVIDUAL" && r.at < first)) return new Date(first);
  return purchasedAt && !Number.isNaN(purchasedAt.getTime()) ? new Date(Math.min(first, purchasedAt.getTime())) : null;
}

/** Pure: same inputs, same answer. Throws on malformed or foreign input. */
export function matchSeatEntitlement(input: SeatEntitlementInput): SeatEntitlementMatch {
  const { tenantId, capacity, assigned, now } = input;
  if (!validId(tenantId) || (capacity !== null && (!Number.isSafeInteger(capacity) || capacity < 0))) {
    throw new Error("Invalid team capacity or tenant");
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("Invalid time");
  const seen = new Set<string>();
  for (const userId of assigned) {
    if (!validId(userId) || seen.has(userId)) throw new Error("Invalid seat assignment");
    seen.add(userId);
  }

  const streams = foldRows(tenantId, input.rows);

  let tier: SeatEntitlementMatch["tier"];
  let winner: StreamState | null = null;
  let legacyPlanMapped = false;
  if (input.rows.length > 0) {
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

  const usable = state === "not-team" ? 0 : capacity ?? assigned.length;
  const active = assigned.slice(0, usable);
  const suspended = assigned.slice(usable);

  return {
    state,
    tier,
    term: winner && tier === "TEAM"
      ? { source: winner.source, streamId: winner.streamId, endsAt: winner.expiresAt, renews }
      : null,
    canAssign: (state === "team-active" || state === "team-ending") && capacity !== null && active.length < capacity,
    active,
    suspended,
    monthlyUsdEstimate: input.seatPriceUsd == null ? null : active.length * input.seatPriceUsd,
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
  seats: { capacity: number | null; assigned: readonly string[]; seatPriceUsd?: number | null },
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
        type: true, planTier: true, expiresAt: true, autoRenew: true, storeEnvironment: true,
      },
    }),
  }));
  if (!tenant) throw new Error("Tenant not visible");
  return matchSeatEntitlement({
    tenantId, rows, persistedPlan: tenant.plan, capacity: seats.capacity, assigned: seats.assigned,
    now, seatPriceUsd: seats.seatPriceUsd,
  });
}
