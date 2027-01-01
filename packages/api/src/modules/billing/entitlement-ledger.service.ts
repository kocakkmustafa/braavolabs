/**
 * BR-P0-003 — persistence layer over entitlement-reducer.ts. This is the
 * module every Stripe/Apple/Google write site should call INSTEAD of
 * writing `tenant.plan` (or `MobileSubscription`) directly.
 *
 * Two operations, deliberately separate:
 *   - appendEntitlementEvent: idempotent insert into the append-only
 *     `entitlement_events` table. Mirrors stripe_webhook_events' own
 *     proven unique-constraint-catches-P2002 pattern (billing/router.ts's
 *     claimWebhookEvent) — but simpler, because appending IS the entire
 *     side effect here. There's no Stripe-style "claimed but the
 *     multi-step handler crashed partway" state to reclaim: either the
 *     row landed or it didn't, and reprojectEntitlement always
 *     re-derives from the complete history rather than trusting "what
 *     just happened", so it's safe to call after a duplicate-skip too.
 *   - reprojectEntitlement: recompute a tenant's current entitlement
 *     from its FULL event history and write the projection
 *     (tenant.plan). Pure recomputation — safe to call repeatedly, after
 *     a crash, or redundantly for a duplicate event, because it doesn't
 *     increment anything; it re-derives the whole answer from scratch
 *     every time. This is what actually makes "duplicate event → single
 *     ledger EFFECT" true: the ledger (event table) might technically
 *     receive a rejected duplicate insert, but the OBSERVABLE effect
 *     (tenant.plan) is recomputed from the same history either way.
 */

import { idDigest } from "./log-digest";
import type { Plan, Prisma } from "@prisma/client";
import { normalizePlanForEntitlement } from "@ai-company-os/core";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { env } from "../../config/env";
import { assertGoogleLineage, googleLineageStore } from "./iap/google-lineage";
import type { StoreEnvironment } from "./store-environment";
import { countedRows } from "./test-purchases";
import { noPaymentGrace } from "./payment-grace";
import { iapLedgerStreamId } from "./entitlement-mapping";
import {
  foldStream,
  combineStreams,
  resolveEntitlement,
  PLAN_RANK,
  type EntitlementEvent,
  type EntitlementSource,
  type EntitlementEventType,
  type StreamState,
} from "./entitlement-reducer";

export interface AppendEntitlementEventInput {
  tenantId: string;
  source: EntitlementSource;
  streamId: string;
  /** The SOURCE's own event/notification id — the dedup key. */
  sourceEventId: string;
  sourceTimestamp: Date;
  type: EntitlementEventType;
  planTier: string | null;
  expiresAt: Date | null;
  autoRenew: boolean;
  /** BRA-253: store environment when known (a mark only, never changes the plan); omitted = unknown, stored as NULL. */
  storeEnvironment?: StoreEnvironment;
  /** BRA-330: Apple /verify only; the moment before the store read. Used as a freshness fence, never stored. */
  observedAt?: Date;
  /** Only Google /verify synthesizes a reusable state identity. Never persist this marker. */
  googleVerification?: true;
}

/** Digest-only proof of which Google replacement chain was provider-verified. */
export interface GoogleEntitlementFence {
  subscriptionId: string;
  rootIdentity: string;
  verifiedAliases: string[];
  /** Persisted provider-read completion time; detects an intervening write. */
  readCompletedAt: Date;
  requireDirectedLineage?: boolean;
}

export const GOOGLE_OBSERVATION_STALE = "Google verification was superseded; retry";

/**
 * Append one entitlement event, idempotently. Returns `true` when this
 * call actually inserted a new row, `false` when it was a duplicate
 * (same source + sourceEventId already recorded by an earlier
 * delivery) — informational only. The caller should call
 * reprojectEntitlement() either way; it's a safe no-op-equivalent on a
 * duplicate since the event history it reads from didn't change.
 */
export async function appendEntitlementEvent(
  input: AppendEntitlementEventInput,
): Promise<boolean> {
  try {
    await prisma.entitlementEvent.create({
      data: {
        tenantId: input.tenantId,
        source: input.source,
        streamId: input.streamId,
        sourceEventId: input.sourceEventId,
        sourceTimestamp: input.sourceTimestamp,
        type: input.type,
        planTier: input.planTier,
        expiresAt: input.expiresAt,
        autoRenew: input.autoRenew,
        ...(input.storeEnvironment === undefined ? {} : { storeEnvironment: input.storeEnvironment }),
      },
    });
    return true;
  } catch (err) {
    const isDuplicate = err instanceof Error && /P2002|Unique constraint/.test(err.message);
    if (isDuplicate) {
      logger.info(
        { tenantDigest: idDigest(input.tenantId), source: input.source, sourceEventId: input.sourceEventId },
        "Entitlement event duplicate — already recorded, skipping append (still reprojecting)",
      );
      return false;
    }
    throw err;
  }
}

/** Fallback plan when a tenant somehow isn't found — should never
 * happen in practice (the FK guarantees the tenant existed at insert
 * time), but reprojectEntitlement must not throw into a webhook 500
 * over a race with tenant deletion. */
const FALLBACK_PLAN = "MANUAL_REVIEW" as Plan;

function isKnownPlan(value: string): boolean {
  return value in PLAN_RANK;
}

type EntitlementRow = {
  id: string;
  source: string;
  streamId: string;
  sourceTimestamp: Date;
  type: string;
  planTier: string | null;
  expiresAt: Date | null;
  autoRenew: boolean;
  storeEnvironment?: string | null;
};

export interface EntitlementProjection {
  effectiveTier: "INDIVIDUAL" | "TEAM" | null;
  winner: StreamState | null;
  source: EntitlementSource | null;
  streamId: string | null;
  expiresAt: Date | null;
  autoRenew: boolean | null;
  hasManualReview: boolean;
}

function projectRows(tenantId: string, rows: readonly EntitlementRow[], now: Date): EntitlementProjection {
  const byStream = new Map<string, EntitlementEvent[]>();
  for (const row of countedRows(tenantId, rows)) {
    const event: EntitlementEvent = {
      id: row.id,
      source: row.source as EntitlementSource,
      streamId: row.streamId,
      sourceTimestamp: row.sourceTimestamp,
      type: row.type as EntitlementEventType,
      planTier: row.planTier,
      expiresAt: row.expiresAt,
      autoRenew: row.autoRenew,
    };
    const key = `${event.source}\0${event.streamId}`;
    const list = byStream.get(key);
    if (list) list.push(event);
    else byStream.set(key, [event]);
  }

  const streamStates = [...byStream.values()]
    .map((events) => foldStream(events, noPaymentGrace()))
    .filter((state): state is StreamState => state !== null);
  const winner = combineStreams(streamStates, now);
  const resolved = resolveEntitlement(winner, now);
  const effectiveTier = resolved === "INDIVIDUAL" || resolved === "TEAM" ? resolved : null;

  return {
    effectiveTier,
    winner,
    source: winner?.source ?? null,
    streamId: winner?.streamId ?? null,
    expiresAt: winner?.expiresAt ?? null,
    autoRenew: winner?.autoRenew ?? null,
    // Only while it runs: a plan that ended needs nobody to look at it and does not stand in the way of a new one.
    hasManualReview: streamStates.some((state) => state.planTier === "MANUAL_REVIEW" &&
      (state.status === "in_grace_period" || (state.status === "active" && (!state.expiresAt || state.expiresAt > now)))),
  };
}

/** Read-only view used by the IAP API; no tenant.plan write is performed. */
export async function getEntitlementProjection(
  tenantId: string,
  now = new Date(),
): Promise<EntitlementProjection> {
  const rows = await prisma.entitlementEvent.findMany({ where: { tenantId } });
  return projectRows(tenantId, rows, now);
}

/**
 * Whether the end of this App Store subscription is on record. Not while it was recorded by `eventId` itself: that
 * delivery came back because a later step failed, and has the rest still to do.
 */
export async function appleEndOnRecord(tenantId: string, originalTransactionId: string, eventId: string): Promise<boolean> {
  const rows = await prisma.entitlementEvent.findMany({
    where: { tenantId, source: "apple", streamId: iapLedgerStreamId("apple", originalTransactionId) },
  });
  if (rows.some((row) => row.sourceEventId === eventId)) return false;
  const status = foldStream(rows as unknown as EntitlementEvent[])?.status;
  return status !== undefined && status !== "active" && status !== "in_grace_period";
}

/**
 * Paid gates must evaluate expiry even when no new provider event arrives.
 * Existing ledger history is authoritative; tenant.plan is only the baseline
 * for tenants that predate the ledger. An optional unextended transaction
 * client keeps callers holding the tenant lock on the same RLS connection.
 */
export async function getEffectivePlan(
  tenantId: string,
  persistedPlan: unknown,
  options: {
    now?: Date;
    client?: Pick<Prisma.TransactionClient, "entitlementEvent">;
  } = {},
): Promise<ReturnType<typeof normalizePlanForEntitlement>> {
  const rows = await (options.client ?? prisma).entitlementEvent.findMany({ where: { tenantId } });
  if (rows.length === 0) return normalizePlanForEntitlement(typeof persistedPlan === "string" ? persistedPlan : null);
  return projectRows(tenantId, rows, options.now ?? new Date()).effectiveTier ?? "MANUAL_REVIEW";
}

/**
 * Take the per-tenant row lock (`SELECT ... FOR UPDATE`) so concurrent
 * read-modify-write sequences for the SAME tenant serialize. Must be called
 * with the `tx` of a tenantTx callback (un-extended client, single
 * connection), never with a tx from prisma.$transaction: see the deadlock
 * note in reprojectEntitlement.
 */
export async function lockTenantRow(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`;
}

/**
 * Recompute a tenant's current entitlement from its FULL event history
 * (all sources, all streams) and write the projection to tenant.plan.
 * Safe to call repeatedly, after a crash, or redundantly on a duplicate
 * event — it never trusts "what the last write said", only what the
 * complete ledger says right now.
 *
 * R2 fix (2026-08-19): the read (findMany) and write (tenant.update)
 * used to be two separate round trips with no lock between them. Proven
 * exploit against a real DB: request A reads before request B's
 * concurrent event exists, B fully completes (read+write) with the
 * correct, complete picture, then A's write — computed from a STALE,
 * incomplete event set — lands last and silently overwrites B's correct
 * result. Only self-heals if some future event happens to arrive for
 * this tenant; otherwise the wrong plan sticks indefinitely. Fixed by
 * locking the tenant row for the duration of the read-modify-write, so
 * two concurrent reprojections for the SAME tenant serialize (different
 * tenants lock different rows — this doesn't serialize unrelated
 * traffic). `SELECT ... FOR UPDATE` rather than bumping the whole
 * transaction's isolation level: locks exactly the one row this
 * function is about to write, nothing broader.
 */
export async function reprojectEntitlement(tenantId: string): Promise<Plan> {
  // MUST be tenantTx, NOT prisma.$transaction. The `tx` handed to a
  // $transaction callback on the EXTENDED client is itself extended, so every
  // model op inside re-enters the RLS wrapper in lib/db.ts. With a tenant
  // context that wrapper opens a SEPARATE interactive transaction on a
  // DIFFERENT pooled connection — whose `tenants` UPDATE then blocks forever on
  // the FOR UPDATE lock the OUTER transaction still holds. Postgres sees no
  // cycle (the outer transaction is waiting on the app, not on the database),
  // so it never breaks the deadlock, and each hung request pins two pooled
  // connections until the pool is exhausted and every query in the process
  // fails. Reproduced against real Postgres: unextended control 16ms,
  // system-scoped passthrough 3ms, tenant-bound path never returned.
  //
  // tenantTx runs on the UN-extended `base` client, so its `tx` cannot
  // re-enter, every statement shares one connection, and the FOR UPDATE below
  // actually serializes the read-modify-write it was added for.
  return tenantTx(async (tx) => {
    await lockTenantRow(tx, tenantId);

    const rows = await tx.entitlementEvent.findMany({ where: { tenantId } });

    const projection = projectRows(tenantId, rows, new Date());
    const resolved = projection.effectiveTier ?? "MANUAL_REVIEW";
    const plan = (isKnownPlan(resolved) ? resolved : FALLBACK_PLAN) as Plan;

    if (!isKnownPlan(resolved)) {
      // Defensive — should be unreachable: resolveEntitlement only ever
      // returns "FREE" or a planTier some event actually carried, and
      // every write site is expected to pass a real catalog tier. Fail
      // closed (FREE) rather than write a plan string the Plan enum
      // doesn't recognize (which Prisma would reject anyway).
      logger.warn({ tenantDigest: idDigest(tenantId), resolved }, "reprojectEntitlement: reducer returned an unrecognized plan tier — falling back to FREE");
    }

    await tx.tenant.update({ where: { id: tenantId }, data: { plan } });
    return plan;
  });
}

/** Run a digest-only Google purchase effect under its root ownership lock. */
export async function withCurrentGooglePurchase<T>(
  tenantId: string,
  googleFence: GoogleEntitlementFence,
  effect: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<{ value: T } | null> {
  if (googleFence.verifiedAliases.length === 0) {
    throw new Error("Google entitlement fence requires verified aliases");
  }
  // Google purchase tokens are replaced in a backwards-linked chain, while
  // every replacement shares one root entitlement stream. Claim/update paths
  // lock this subscription row BEFORE adding an alias. Checking the aliases
  // and running the effect under the SAME row lock prevents a late old-token
  // event or manual-review decision after a newer replacement is claimed.
  return tenantTx(async (tx) => {
    const owner = await tx.$queryRaw<Array<{ id: string; last_verified_at: Date }>>`
      SELECT id, last_verified_at FROM mobile_subscriptions
      WHERE id = ${googleFence.subscriptionId}
        AND tenant_id = ${tenantId}
        AND provider = 'google'
        AND original_transaction_id = ${googleFence.rootIdentity}
      FOR UPDATE
    `;
    if (owner.length !== 1) throw new Error("Google entitlement owner is unavailable");
    // A later provider read may have committed between ownership update and
    // this effect. The alias chain can be unchanged for a revoke/reactivation,
    // so it cannot serve as the only freshness fence.
    if (owner[0]!.last_verified_at.getTime() !== googleFence.readCompletedAt.getTime()) {
      throw new AppError(409, GOOGLE_OBSERVATION_STALE);
    }

    // Global enabled state cannot be bypassed by a caller omitting a flag.
    if (env.GOOGLE_PURCHASE_LINEAGE_ENABLED || googleFence.requireDirectedLineage) {
      if (!await assertGoogleLineage(googleLineageStore(tx.googlePurchaseAlias), {
        tenantId, subscriptionId: googleFence.subscriptionId, rootIdentity: googleFence.rootIdentity,
        aliases: googleFence.verifiedAliases,
      })) return null;
    }

    const newerAlias = await tx.googlePurchaseAlias.findFirst({
      where: {
        tenantId,
        mobileSubscriptionId: googleFence.subscriptionId,
        provider: "google",
        canonicalRootIdentity: googleFence.rootIdentity,
        state: "active",
        tokenDigest: { notIn: googleFence.verifiedAliases },
      },
      select: { tokenDigest: true },
    });
    if (newerAlias) return null;
    return { value: await effect(tx) };
  });
}

async function appendCurrentGoogleEvent(
  tx: Prisma.TransactionClient,
  { googleVerification, ...input }: AppendEntitlementEventInput,
): Promise<void> {
  if (input.source !== "google") {
    throw new Error("Google entitlement fence requires a Google event");
  }
  // The reducer orders by sourceTimestamp, not insertion order. A Google
  // RTDN for an old token may carry a publishTime later than a replacement
  // /verify. Since we re-fetch current provider state before each write,
  // preserve provider order unless it would put this freshly verified state
  // behind a previously committed event on this Google root. In that case,
  // bump one millisecond past it under the same lock.
  const latest = await tx.entitlementEvent.findFirst({
    where: { tenantId: input.tenantId, source: "google", streamId: input.streamId },
    orderBy: [{ sourceTimestamp: "desc" }, { id: "desc" }],
    select: {
      id: true, sourceTimestamp: true, sourceEventId: true,
      type: true, planTier: true, expiresAt: true, autoRenew: true,
    },
  });
  const previousTime = latest?.sourceTimestamp.getTime() ?? Number.NEGATIVE_INFINITY;
  const nextTime = Math.max(input.sourceTimestamp.getTime(), previousTime + 1);
  if (!Number.isFinite(nextTime) || nextTime > 8_640_000_000_000_000) {
    throw new Error("Google entitlement event ordering exhausted");
  }
  // Only a verification identifies a state, which may recur (on/off/on or
  // paused/active/paused). Under the root lock, key a return to a prior
  // state to its predecessor. An immediate retry still hits the base key.
  // RTDN message IDs identify deliveries and must never be rewritten.
  let sourceEventId = input.sourceEventId;
  if (googleVerification && latest && latest.sourceEventId !== sourceEventId
    && !latest.sourceEventId.startsWith(`${sourceEventId}:after:`)) {
    const existing = await tx.entitlementEvent.findFirst({
      where: { tenantId: input.tenantId, source: "google", sourceEventId },
      select: { id: true, streamId: true },
    });
    if (existing?.streamId && existing.streamId !== input.streamId) {
      throw new Error("Google entitlement event identity crossed streams");
    }
    // A separate RTDN delivery can confirm the same state. A renewal and
    // a purchase both grant active access in the reducer. Only collapse
    // an already known verification, never the first one for a new token.
    if (existing) {
      const sameState = (latest.type === input.type
        || (latest.type === "renewal" && input.type === "purchase"))
        && latest.planTier === input.planTier
        && latest.expiresAt?.getTime() === input.expiresAt?.getTime()
        && latest.autoRenew === input.autoRenew;
      if (sameState) return;
      sourceEventId = `${input.sourceEventId}:after:${latest.id}`;
    }
  }
  await tx.entitlementEvent.createMany({
    data: [{ ...input, sourceEventId, sourceTimestamp: new Date(nextTime) }],
    skipDuplicates: true,
  });
}

const APPLE_VERIFY_EVENT_PREFIX = "verify:";

/**
 * Apple /verify has no provider-issued event id; its deterministic identity
 * (status, expiry, tier, autoRenew) recurs when a state comes back after an
 * intervening one (auto-renew on, off, on again). A plain insert would be
 * silently skipped as a duplicate and the stream would stay on the middle
 * state. Under the tenant lock: if the identity is already in the ledger and
 * the stream's latest event is not that identity (or a re-entry of it), bind
 * the new write to the latest event so it lands as a real new event. Repeat
 * verification of the same state keeps the same identity (no double write).
 * A latest event that is not older than this read wins; nothing is written.
 */
async function appendAppleVerifyEvent(fullInput: AppendEntitlementEventInput): Promise<void> {
  const { observedAt, ...input } = fullInput;
  await tenantTx(async (tx) => {
    await lockTenantRow(tx, input.tenantId);
    const latest = await tx.entitlementEvent.findFirst({
      where: { tenantId: input.tenantId, source: "apple", streamId: input.streamId },
      orderBy: [{ sourceTimestamp: "desc" }, { id: "desc" }],
      select: { id: true, sourceTimestamp: true, sourceEventId: true },
    });
    let sourceEventId = input.sourceEventId;
    const latestIsThisState = latest !== null && latest !== undefined
      && (latest.sourceEventId === input.sourceEventId
        || latest.sourceEventId.startsWith(`${input.sourceEventId}:after:`));
    if (latest && !latestIsThisState) {
      const existing = await tx.entitlementEvent.findFirst({
        where: { source: "apple", sourceEventId: input.sourceEventId },
        select: { id: true, streamId: true },
      });
      if (existing?.streamId && existing.streamId !== input.streamId) {
        throw new Error("Apple entitlement event identity crossed streams");
      }
      if (existing) {
        // Same guard as the re-verify sweeper: an event not older than the
        // moment our store read STARTED (observedAt; falls back to the event
        // timestamp for callers that do not carry it) is fresher than this
        // answer. Never stack a stale answer on top of it (e.g. a newer
        // refund/revoke notification); nothing is written.
        if (latest.sourceTimestamp.getTime() >= (observedAt ?? input.sourceTimestamp).getTime()) {
          logger.warn(
            { tenantDigest: idDigest(input.tenantId), source: input.source },
            "Apple /verify answer is older than the latest ledger event — not written",
          );
          return;
        }
        sourceEventId = `${input.sourceEventId}:after:${latest.id}`;
      }
    }
    await tx.entitlementEvent.createMany({
      data: [{ ...input, sourceEventId }],
      skipDuplicates: true,
    });
  });
}

/** Append an event and reproject the tenant from its complete history. */
export function recordEntitlementEvent(input: AppendEntitlementEventInput): Promise<Plan>;
export function recordEntitlementEvent(
  input: AppendEntitlementEventInput,
  googleFence: GoogleEntitlementFence,
): Promise<Plan | null>;
export async function recordEntitlementEvent(
  input: AppendEntitlementEventInput,
  googleFence?: GoogleEntitlementFence,
): Promise<Plan | null> {
  if (!googleFence) {
    if (input.source === "apple" && input.sourceEventId.startsWith(APPLE_VERIFY_EVENT_PREFIX)) {
      await appendAppleVerifyEvent(input);
    } else {
      await appendEntitlementEvent(input);
    }
    return reprojectEntitlement(input.tenantId);
  }
  if (input.source !== "google") {
    throw new Error("Google entitlement fence requires a Google event");
  }
  const current = await withCurrentGooglePurchase(input.tenantId, googleFence, (tx) =>
    appendCurrentGoogleEvent(tx, input));
  if (!current) return null;
  return reprojectEntitlement(input.tenantId);
}

/** Commit an operator decision and its Google grant as one fenced unit. */
export async function recordGoogleEntitlementWithDecision<T>(
  input: AppendEntitlementEventInput,
  googleFence: GoogleEntitlementFence,
  decide: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<{ decision: T; plan: Plan } | null> {
  if (input.source !== "google") {
    throw new Error("Google decision fence requires a Google event");
  }
  const current = await withCurrentGooglePurchase(input.tenantId, googleFence, async (tx) => {
    const decision = await decide(tx);
    await appendCurrentGoogleEvent(tx, input);
    return decision;
  });
  if (!current) return null;
  return { decision: current.value, plan: await reprojectEntitlement(input.tenantId) };
}
