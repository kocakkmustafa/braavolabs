/**
 * EK4-04: Team seats, mounted at /billing/seats behind the login of the billing router. 404 while TEAM_SEATS is off.
 *
 * GET  /          any member: own seat and the state of the plan; a seat manager also gets the list
 * POST /          give or take seats, bound to the revision the manager saw
 * POST /quantity  change the number of seats bought through Stripe, bound to the number the manager saw
 * POST /refresh   read the bought number from the stores again
 */
import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { getSubscription, updateSubscriptionSeats, type StripeConfig } from "@ai-company-os/integrations";
import { env } from "../../config/env";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { redis } from "../../lib/redis";
import { roleCan } from "../../lib/rbac";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { requirePermission } from "../../middleware/require-permission";
import { iapLedgerStreamId } from "../billing/entitlement-mapping";
import { verifyAppleReceipt } from "../billing/iap/apple";
import { besidePlan } from "../billing/iap/beside-plan";
import { runsForAnotherWorkspace } from "../billing/iap/purchase-account";
import { webSubscriptionOver } from "../billing/web-subscription-over";
import { observeAppleSeats, syncAppleSeats } from "./apple-seats";
import { maySit } from "./gate";
import { teamSeatsEnabled } from "./settings";
import { changeSeats, readSeats, type ChangeResult, type SeatState } from "./store";
import { recordStripeSeats, stripeSeatItem } from "./stripe-seats";
import { noPaymentGrace, owesStripe } from "../billing/payment-grace";

export const seatsRouter = Router();

// The billing router asks for the login already. Asked here too, so that this router is safe wherever it is mounted.
seatsRouter.use(authMiddleware);

seatsRouter.use((_req, _res, next) => next(teamSeatsEnabled() ? undefined : new AppError(404, "Not found")));

const manage = [
  requirePermission("billing:seats"),
  rateLimit({ windowMs: 60_000, maxRequests: 20, keyPrefix: "rl:team-seats" }),
] as const;

function view(state: SeatState, userId: string) {
  const { match } = state;
  return {
    state: match.state,
    revision: state.revision,
    /** Bought seats that can be used; null = not known yet, then everybody keeps working. */
    capacity: state.capacity,
    hasSeat: match.active.includes(userId),
    /** The answer of the seat check when this person starts work now. */
    canStart: maySit(state, userId),
    canAssign: match.canAssign,
    endsAt: match.term?.endsAt ?? null,
    renews: match.term?.renews ?? null,
    monthlyUsdEstimate: match.monthlyUsdEstimate,
  };
}

/** What is over stands in nobody's way, as at the web checkout: the stores and Stripe are asked, but only when something is unclear. */
async function paysUnrecorded(tenantId: string, { pays, unnamedWeb }: SeatState): Promise<boolean> {
  if (pays !== "unrecorded") return false;
  if (unnamedWeb && !await webSubscriptionOver(unnamedWeb)) return true;
  return (await besidePlan(tenantId)).unrecordedPlan;
}

async function managerView(tenantId: string, state: SeatState, userId: string) {
  const stripe = state.streams.filter(s => s.source === "stripe");
  return {
    ...view(state, userId),
    /** Pays for something GET /billing/iap/entitlement does not name: nothing may be sold beside it. */
    unrecordedPlan: await paysUnrecorded(tenantId, state),
    /** Subscriptions that give Team now. `capacity` is their sum, so with more than one it is no number of any purchase. */
    teamPurchases: state.streams.length,
    /** The number POST /quantity changes; null = not bought through one Stripe subscription. */
    stripeQuantity: stripe.length === 1 ? stripe[0]!.quantity : null,
    members: state.members.map(m => ({
      ...m,
      seat: state.match.active.includes(m.id) ? "active" : state.match.suspended.includes(m.id) ? "suspended" : "none",
      purchaser: state.purchasers.includes(m.id),
    })),
  };
}

seatsRouter.get("/", async (req, res, next) => {
  try {
    const { tenantId, userId, role } = req.auth!;
    const state = await readSeats(tenantId);
    res.json(roleCan(role as never, "billing:seats") ? await managerView(tenantId, state, userId) : view(state, userId));
  } catch (err) { next(err); }
});

const REFUSED: Record<Exclude<ChangeResult, "applied" | "unchanged">, [number, string, string]> = {
  forbidden: [403, "Only a workspace admin can change seats.", "SEATS_FORBIDDEN"],
  stale: [409, "Seats changed in the meantime. Load them again.", "SEATS_STALE"],
  "not-member": [422, "This person is not an open member of the workspace.", "SEATS_NOT_A_MEMBER"],
  full: [409, "All bought seats are in use.", "SEATS_FULL"],
  purchaser: [409, "The first seat belongs to the person who bought the subscription.", "SEATS_PURCHASER"],
  term: [409, "Seats can only be added while the Team subscription is active.", "SEATS_NO_TERM"],
  "capacity-unknown": [409, "The number of bought seats is not known yet. Refresh it first.", "SEATS_UNKNOWN"],
};

const changeSchema = z.object({
  revision: z.number().int().min(0),
  changes: z.array(z.object({ action: z.enum(["assign", "revoke"]), userId: z.string().min(1).max(200) }).strict()).min(1).max(200),
}).strict();

seatsRouter.post("/", ...manage, async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const { revision, changes } = changeSchema.parse(req.body);
    const { result, state } = await changeSeats({ tenantId, userId }, revision, changes);
    if (result !== "applied" && result !== "unchanged") {
      const [status, message, code] = REFUSED[result];
      throw new AppError(status, message, undefined, code);
    }
    const store = await syncAppleSeats(tenantId);
    res.json({ result, store, ...await managerView(tenantId, state, userId) });
  } catch (err) { next(err); }
});

function stripeConfig(): StripeConfig {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) throw new AppError(503, "Stripe not configured");
  return { secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET };
}

const quantitySchema = z.object({
  quantity: z.number().int().min(1).refine(Number.isSafeInteger),
  expectedQuantity: z.number().int().min(0),
}).strict();

/** Two managers at one moment would both see the old number, and the last one would win: read and update are one step. */
async function changeQuantityOnce(who: { tenantId: string; userId: string }, wish: z.infer<typeof quantitySchema>) {
  const key = `team-seats:quantity:${who.tenantId}`;
  const mine = randomUUID();
  const taken = () => new AppError(409, "The number of bought seats is being changed right now. Load it again.", undefined, "SEATS_STALE");
  if (await redis.set(key, mine, "EX", 120, "NX") === null) throw taken();
  // Reading took longer than the claim lasts: the next manager may be changing the number, so this one sends nothing.
  const stillMine = async () => { if (await redis.eval(KEEP_CLAIM, 1, key, mine, 300) !== 1) throw taken(); };
  // Only the own claim: that of the next manager stays. If the release fails the claim ends by itself.
  try { return await changeQuantity(who, wish, stillMine); } finally { await redis.eval(END_CLAIM, 1, key, mine).catch(() => undefined); }
}

const KEEP_CLAIM = `if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end return redis.call('expire', KEYS[1], ARGV[2])`;
const END_CLAIM = `if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end return redis.call('del', KEYS[1])`;

async function changeQuantity({ tenantId, userId }: { tenantId: string; userId: string }, { quantity, expectedQuantity }: z.infer<typeof quantitySchema>, stillMine: () => Promise<void>) {
  const config = stripeConfig();
  const state = await readSeats(tenantId);
  const streams = state.streams.filter(s => s.source === "stripe");
  // An unpaid web plan grants no seats, so it is not among the streams.
  if (state.streams.length === 0 && state.unnamedWeb && noPaymentGrace()) {
    const [status, message, code] = REFUSED.term;
    throw new AppError(status, message, undefined, code);
  }
  if (streams.length !== 1) throw new AppError(409, "This Team plan was not bought on the web. Change the seats in the store.", undefined, "SEATS_NOT_STRIPE");
  const { streamId, quantity: known } = streams[0]!;
  const subscription = await getSubscription(config, streamId);
  const item = subscription && stripeSeatItem(subscription);
  if (!item) throw new AppError(502, "The subscription could not be read.", undefined, "SEATS_UNAVAILABLE");
  // More seats than are paid do not count (recordStripeSeats): the manager sees, and changes, the number that is paid.
  const owes = owesStripe(subscription!);
  const paid = owes ? Math.min(item.quantity, known ?? item.quantity) : item.quantity;
  if (expectedQuantity !== item.quantity && expectedQuantity !== paid) {
    throw new AppError(409, "The number of bought seats changed in the meantime. Load it again.", { quantity: item.quantity }, "SEATS_STALE");
  }
  // Fewer seats than people sitting on them would switch somebody off silently: free the seats first.
  const after = (state.capacity ?? paid) - paid + quantity;
  if (quantity < paid && after < state.assigned.length) {
    throw new AppError(409, "More members have a seat than would be left. Take seats away first.", { assigned: state.assigned.length }, "SEATS_IN_USE");
  }
  if (quantity > paid && (owes || (state.match.state !== "team-active" && state.match.state !== "team-ending"))) {
    const [status, message, code] = REFUSED.term;
    throw new AppError(status, message, undefined, code);
  }
  const changed = quantity !== item.quantity;
  if (changed) {
    const log = (action: string) => prisma.activityLog.create({ data: {
      tenantId, actor: userId, action, resource: "tenant", resourceId: tenantId, details: { from: item.quantity, to: quantity },
    } });
    await stillMine();
    await log("billing.seat_quantity_requested");
    await updateSubscriptionSeats(config, streamId, item.id, quantity, quantity > item.quantity);
    await log("billing.seat_quantity_changed");
  }
  return { changed, quantity };
}

seatsRouter.post("/quantity", ...manage, async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const changed = await changeQuantityOnce({ tenantId, userId }, quantitySchema.parse(req.body));
    // Nothing is counted here: the signed Stripe event brings the new number.
    res.status(changed.changed ? 202 : 200).json(changed);
  } catch (err) { next(err); }
});

seatsRouter.post("/refresh", ...manage, async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const { streams } = await readSeats(tenantId);
    const apple = streams.some(s => s.source === "apple") ? await prisma.mobileSubscription.findMany({
      where: { tenantId, provider: "apple" }, select: { id: true, originalTransactionId: true, productId: true },
    }) : [];
    let failed = 0;
    for (const { source, streamId } of streams) {
      try {
        if (source === "stripe") {
          // One second back: an event of the same second is newer than this read.
          const at = new Date((Math.floor(Date.now() / 1000) - 1) * 1000);
          const subscription = await getSubscription(stripeConfig(), streamId);
          if (!subscription) throw new Error("subscription not readable");
          await recordStripeSeats(tenantId, subscription, at, `refresh:${randomUUID()}`);
        } else if (source === "apple") {
          const row = apple.find(a => iapLedgerStreamId("apple", a.originalTransactionId) === streamId);
          if (!row) throw new Error("subscription row missing");
          const verified = await verifyAppleReceipt(row.originalTransactionId, row.productId, { timeoutMs: 10_000 });
          if (await runsForAnotherWorkspace(prisma, { tenantId, subscriptionId: row.id }, verified)) throw new Error("bought for another workspace");
          await observeAppleSeats({ tenantId, verified, eventId: `refresh:${randomUUID()}` });
        }
      } catch (err) {
        failed += 1;
        logger.warn({ err, source, code: "SEATS_REFRESH" }, "Bought seats could not be read");
      }
    }
    const store = await syncAppleSeats(tenantId);
    res.json({ store, unread: failed, ...await managerView(tenantId, await readSeats(tenantId), userId) });
  } catch (err) { next(err); }
});
