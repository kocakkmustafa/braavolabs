/**
 * EK4-04: App Store subscriptions with several seats and developer-hosted invitations.
 *
 * Apple sells the seats and knows their number; who sits on them is our record (store.ts). Two things go to Apple:
 *   Get Seat Info         how many seats the subscription has now, all later additions included
 *   Claim / Unclaim Seat  that a member other than the buyer occupies a seat, or no longer does
 * (developer.apple.com/documentation/appstoreserverapi, version 1.23).
 *
 * Every claim is written before it is sent, with the request id that makes the call safe to repeat, so a crash or a
 * second server never takes a second seat. The rows are append-only (activity_log, `team_seats.claim`); the last
 * phase of a request id is its state: requested, claimed, releasing, released. A seat Apple takes back before we heard
 * the answer to its claim is a row of its own (`team_seats.unclaimed`), read when that answer arrives.
 */
import { randomUUID } from "node:crypto";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { signAppStoreJwt, type VerifiedReceipt } from "../billing/iap/apple";
import { iapLedgerStreamId } from "../billing/entitlement-mapping";
import { lockTenantRow } from "../billing/entitlement-ledger.service";
import { isSingleSeatPurchase, teamSeatsEnabled } from "./settings";
import { teamSince } from "./entitlement-match";
import { refusesTestTeam } from "../billing/test-purchases";
import { digest, loadSeats, recordCapacity, writeRevision, type SeatState, type Tx } from "./store";

const PRODUCTION = "https://api.storekit.apple.com";
const SANDBOX = "https://api.storekit-sandbox.apple.com";
const NO_AVAILABLE_SEATS = 4000251;
export const CLAIM_ACTION = "team_seats.claim";
export const UNCLAIMED_ACTION = "team_seats.unclaimed";
type Phase = "requested" | "claimed" | "releasing" | "released";

interface Chain { originalTransactionId: string; sandbox: boolean }

/** `null` = the store answered 404 for this subscription or seat. */
async function call(chain: Chain, method: "GET" | "POST" | "DELETE", path = "", body?: object): Promise<any> {
  const url = `${chain.sandbox ? SANDBOX : PRODUCTION}/groups/v1/transactions/${encodeURIComponent(chain.originalTransactionId)}/seats${path}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${signAppStoreJwt()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null;
  const answer = await res.json().catch(() => null) as { errorCode?: unknown } | null;
  if (!res.ok) throw Object.assign(new AppError(502, `Apple seat request failed: ${res.status}`), { appleCode: answer?.errorCode });
  return answer ?? {};
}

/**
 * Ask Apple how many seats this purchase has and keep the answer. An ordinary purchase is one seat or stays unknown
 * (isSingleSeatPurchase). Does nothing for a group whose invitations Apple hosts (its members are not ours to seat;
 * capacity stays unknown) or while the switch is off.
 */
export async function observeAppleSeats(input: {
  tenantId: string; verified: VerifiedReceipt; eventId: string;
}): Promise<boolean> {
  const { tenantId, verified, eventId } = input;
  const group = verified.groupSeats;
  if (!teamSeatsEnabled() || group?.assignedByGroup) return false;
  if (verified.status !== "active" && verified.status !== "in_grace_period") return false;
  if (refusesTestTeam(tenantId, verified.storeEnvironment)) return false; // gives no Team, so there is nothing to count
  const streamId = iapLedgerStreamId("apple", verified.originalTransactionId);
  if (!group) {
    const rows = await prisma.entitlementEvent.findMany({
      where: { tenantId, source: "apple", streamId },
      select: { id: true, tenantId: true, source: true, streamId: true, sourceTimestamp: true, type: true, planTier: true, expiresAt: true, autoRenew: true },
    });
    const purchasedAt = verified.originalPurchaseAt === undefined ? verified.startedAt : verified.originalPurchaseAt;
    if (!isSingleSeatPurchase(teamSince(rows, "apple", streamId, purchasedAt))) return false;
  }
  if (group && group.management !== "DEVELOPER") {
    logger.warn({ code: "APPLE_GROUP_NOT_DEVELOPER_HOSTED" }, "Team purchase without developer-hosted invitations: seats not counted");
    return false;
  }
  const at = new Date();
  const info = group ? await call({ originalTransactionId: verified.originalTransactionId, sandbox: verified.storeEnvironment === "sandbox" }, "GET")
    : { totalSeatCount: 1 };
  if (!Number.isSafeInteger(info?.totalSeatCount) || info.totalSeatCount < 1) throw new AppError(502, "Apple returned no seat number");
  // Known from the login that verified the purchase, also when that was before Team seats were switched on.
  const subscription = await prisma.mobileSubscription.findFirst({
    where: { tenantId, provider: "apple", originalTransactionId: verified.originalTransactionId }, select: { id: true },
  });
  const proofs = subscription ? await prisma.activityLog.findMany({
    where: { tenantId, action: "billing.iap.verified", resourceId: subscription.id },
    orderBy: { createdAt: "asc" }, distinct: ["actor"], select: { actor: true },
  }) : [];
  await recordCapacity({
    tenantId, source: "apple", streamId, quantity: info.totalSeatCount, group: !!group, at, eventId, provenBy: proofs.map(p => p.actor),
  });
  return true;
}

interface Claim { requestId: string; streamId: string; userId: string; seatClaimId: string | null; phase: Phase }
const ORDER: Record<Phase, number> = { requested: 0, claimed: 1, releasing: 2, released: 3 };

async function readClaims(tx: Tx, tenantId: string): Promise<Claim[]> {
  const rows = await tx.activityLog.findMany({
    where: { tenantId, action: CLAIM_ACTION }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { resourceId: true, details: true },
  });
  const out = new Map<string, Claim>();
  for (const row of rows) {
    const d = row.details as { requestId: string; userId: string; phase: Phase; seatClaimId?: string };
    const claim = out.get(d.requestId) ?? { requestId: d.requestId, streamId: row.resourceId ?? "", userId: d.userId, seatClaimId: null, phase: d.phase };
    if (ORDER[d.phase] > ORDER[claim.phase]) claim.phase = d.phase;
    claim.seatClaimId ??= d.seatClaimId ?? null;
    out.set(d.requestId, claim);
  }
  return [...out.values()];
}

function writePhase(tx: Pick<Tx, "activityLog">, tenantId: string, claim: Claim, phase: Phase) {
  return tx.activityLog.createMany({
    data: [{
      id: `seatclaim_${claim.requestId}_${phase}`, tenantId, actor: "system", action: CLAIM_ACTION,
      resource: "tenant", resourceId: claim.streamId,
      details: { requestId: claim.requestId, userId: claim.userId, phase, ...(claim.seatClaimId ? { seatClaimId: claim.seatClaimId } : {}) },
    }],
    skipDuplicates: true,
  });
}

/** Which member sits on which Apple subscription. The buyer holds the first seat and is never claimed. */
export function wantedClaims(state: SeatState, claims: readonly Claim[]): Map<string, Set<string>> {
  const left = new Set(state.match.active.filter(id => !state.purchasers.includes(id)));
  const wanted = new Map<string, Set<string>>();
  const streams = state.streams.filter(s => s.source === "apple" && s.quantity !== null);
  const room = (s: SeatState["streams"][number]) => s.quantity! - 1 - wanted.get(s.streamId)!.size;
  for (const s of streams) {
    wanted.set(s.streamId, new Set());
    for (const c of claims) {
      if (c.streamId === s.streamId && ORDER[c.phase] < ORDER.releasing && left.has(c.userId) && room(s) > 0) {
        wanted.get(s.streamId)!.add(c.userId);
        left.delete(c.userId);
      }
    }
  }
  for (const s of streams) for (const id of left) {
    if (room(s) <= 0) break;
    wanted.get(s.streamId)!.add(id);
    left.delete(id);
  }
  return wanted;
}

/** Decide and write what has to be sent; nothing leaves the server here. */
async function plan(tenantId: string): Promise<Claim[]> {
  return tenantTx(async tx => {
    await lockTenantRow(tx, tenantId);
    const claims = await readClaims(tx, tenantId);
    const wanted = wantedClaims(await loadSeats(tx, tenantId), claims);
    for (const [streamId, users] of wanted) {
      const held = new Set<string>();
      for (const c of claims) {
        if (c.streamId !== streamId || ORDER[c.phase] >= ORDER.releasing) continue;
        if (users.has(c.userId) && !held.has(c.userId)) { held.add(c.userId); continue; }
        await writePhase(tx, tenantId, c, "releasing");
        c.phase = "releasing";
      }
      for (const userId of users) {
        if (held.has(userId)) continue;
        const claim: Claim = { requestId: randomUUID(), streamId, userId, seatClaimId: null, phase: "requested" };
        await writePhase(tx, tenantId, claim, "requested");
        claims.push(claim);
      }
    }
    // Releases first: they make the room the new claims need. An ended subscription takes no seat call any more.
    return claims.filter(c => wanted.has(c.streamId) && (c.phase === "releasing" || c.phase === "requested"))
      .sort((a, b) => ORDER[b.phase] - ORDER[a.phase]);
  });
}

const unclaimedId = (tenantId: string, seatClaimId: string) => `seatunclaimed_${digest(tenantId, seatClaimId)}`;

/** Apple took these seats back: the claims end here, and their members lose the seat. The caller holds the tenant row lock. */
async function endClaims(tx: Tx, tenantId: string, claims: readonly Claim[]): Promise<void> {
  const gone = new Set<string>();
  for (const c of claims) {
    if (c.phase === "released") continue;
    if (c.phase === "claimed") gone.add(c.userId);
    await writePhase(tx, tenantId, c, "released");
  }
  if (!gone.size) return;
  const { assigned } = await loadSeats(tx, tenantId);
  const changes = assigned.filter(id => gone.has(id)).map(userId => ({ action: "revoke" as const, userId }));
  if (changes.length) {
    await writeRevision(tx, tenantId, { assigned: assigned.filter(id => !gone.has(id)), actor: "apple", reason: "store_unclaim", changes });
  }
}

/** "unclaimed": Apple had already taken this seat back; its member lost it now, so the list has to be looked at again. */
async function send(tenantId: string, chain: Chain, claim: Claim): Promise<"sent" | "unclaimed"> {
  if (!claim.seatClaimId) {
    // Also before a release: an earlier call may have claimed the seat without us hearing the answer.
    try {
      const answer = await call(chain, "POST", "", { requestIdentifier: claim.requestId });
      if (typeof answer?.seatClaimId !== "string" || !answer.seatClaimId) throw new AppError(502, "Apple returned no seat claim");
      claim.seatClaimId = answer.seatClaimId as string;
    } catch (err) {
      if (claim.phase !== "releasing" || (err as { appleCode?: unknown }).appleCode !== NO_AVAILABLE_SEATS) throw err;
    }
    if (claim.phase === "requested") {
      const after = await tenantTx(async tx => {
        await lockTenantRow(tx, tenantId);
        await writePhase(tx, tenantId, claim, "claimed");
        const now = (await readClaims(tx, tenantId)).find(c => c.requestId === claim.requestId);
        if (now && ORDER[now.phase] >= ORDER.releasing) return "released";
        const unclaimed = await tx.activityLog.findFirst({
          where: { tenantId, id: unclaimedId(tenantId, claim.seatClaimId!), action: UNCLAIMED_ACTION }, select: { id: true },
        });
        if (!unclaimed) return "sent";
        await endClaims(tx, tenantId, [{ ...claim, phase: "claimed" }]);
        return "unclaimed";
      });
      if (after !== "released") return after;
      // Another sync released this seat while our request was under way; it may have reached Apple after the release.
    }
  }
  if (claim.seatClaimId) await call(chain, "DELETE", `/${encodeURIComponent(claim.seatClaimId)}`);
  await writePhase(prisma as unknown as Tx, tenantId, claim, "released");
  return "sent";
}

/**
 * Bring Apple's seat claims in line with our seats. Runs after the change is committed and never undoes it: what
 * could not be sent stays written and is sent by the next change, store notification or refresh.
 */
export async function syncAppleSeats(tenantId: string): Promise<"none" | "ok" | "pending"> {
  if (!teamSeatsEnabled()) return "none";
  try {
    const todo = await plan(tenantId);
    if (!todo.length) return "none";
    const rows = await prisma.mobileSubscription.findMany({
      where: { tenantId, provider: "apple" }, select: { originalTransactionId: true, storeEnvironment: true },
    });
    const chains = new Map(rows.map(r => [iapLedgerStreamId("apple", r.originalTransactionId),
      { originalTransactionId: r.originalTransactionId, sandbox: r.storeEnvironment === "sandbox" }]));
    let failed = 0;
    let unclaimed = false;
    for (const claim of todo) {
      const chain = chains.get(claim.streamId);
      try {
        if (!chain) throw new Error("Apple subscription row missing");
        if (await send(tenantId, chain, claim) === "unclaimed") unclaimed = true;
      } catch (err) {
        failed += 1;
        logger.warn({ code: "APPLE_SEAT_SYNC", phase: claim.phase, appleCode: (err as { appleCode?: unknown }).appleCode },
          "Apple seat claim not sent; it stays open for the next sync");
      }
    }
    // A seat became free on the way: the next member on the list gets it now. What failed stays open for the next sync.
    if (unclaimed && !failed) return await syncAppleSeats(tenantId) === "pending" ? "pending" : "ok";
    return failed ? "pending" : "ok";
  } catch (err) {
    logger.error({ err, code: "APPLE_SEAT_SYNC" }, "Apple seat sync failed");
    return "pending";
  }
}

/**
 * UNCLAIM_SEATS: the App Store took these seats back, so their members lose the seat here too. Written down with the
 * switch off as well (it changes nothing until it is on again), and also when we cannot say yet whose seat it is: Apple
 * stops sending a message after some days, and an open claim can wait longer than that for its answer.
 */
export async function applyAppleUnclaim(tenantId: string, seatClaimIds: readonly string[]): Promise<void> {
  await tenantTx(async tx => {
    await lockTenantRow(tx, tenantId);
    const claims = await readClaims(tx, tenantId);
    const known = new Set(claims.map(c => c.seatClaimId));
    const unknown = seatClaimIds.filter(id => !known.has(id));
    // Without a claim that waits for its answer it is a seat we never gave.
    if (unknown.length && claims.some(c => c.phase === "requested")) {
      await tx.activityLog.createMany({
        data: unknown.map(seatClaimId => ({
          id: unclaimedId(tenantId, seatClaimId), tenantId, actor: "apple", action: UNCLAIMED_ACTION,
          resource: "tenant", resourceId: tenantId, details: { seatClaimId },
        })),
        skipDuplicates: true,
      });
    }
    await endClaims(tx, tenantId, claims.filter(c => c.seatClaimId && seatClaimIds.includes(c.seatClaimId)));
  });
}
