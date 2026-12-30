/**
 * Ends the web subscription of a deleted account at the payment provider: at once, no further charge, no refund.
 *
 * The order is a row of `subscription_ends`, written in the transaction that deletes the workspace. The request then tries
 * once and does not wait long; what is not confirmed by then is tried again here until the provider proves the end, also
 * after a restart. The row holds the provider's own ids only, and goes with the confirmation. A row that stays is the
 * operator's list of what may still be charged: docs/runbooks/subscription-end.md.
 *
 * Store subscriptions are not touched: only the person can cancel those, in the store.
 */
import type { Prisma } from "@prisma/client";
import { endSubscriptions, isStripeEgressRefusal, type SubscriptionIds } from "@ai-company-os/integrations";
import { env } from "../../config/env";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithoutTenant } from "../../lib/tenant-context";
import { idDigest } from "./log-digest";

const MINUTE = 60_000;
/** Pause after the first, second, ... attempt. The last one repeats: an order is never given up. */
const PAUSES = [5 * MINUTE, 15 * MINUTE, 60 * MINUTE, 6 * 60 * MINUTE, 24 * 60 * MINUTE];
const pause = (attempts: number) => PAUSES[Math.min(attempts, PAUSES.length) - 1]!;
const TICK_MS = 5 * MINUTE;
const PER_TICK = 20;
/** How long the person who deletes the account waits for the provider. */
export const REQUEST_WAIT_MS = 8_000;

export type SubscriptionCancellation = "NONE" | "ENDED" | "PENDING";
type Outcome = "ended" | "unknown" | "unread" | "refused" | "not_configured";

export interface OpenSubscriptionEnd {
  id: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  attempts: number;
}
const FIELDS = { id: true, stripeCustomerId: true, stripeSubscriptionId: true, attempts: true } as const;

/**
 * Call in the transaction that deletes the workspace. A customer without a subscription on record is asked about too: the
 * notice of a payment may still be on its way. Null, and nothing is written, when the provider never knew the workspace.
 */
export async function recordSubscriptionEnd(tx: Prisma.TransactionClient, ids: SubscriptionIds): Promise<OpenSubscriptionEnd | null> {
  if (!ids.customerId && !ids.subscriptionId) return null;
  return tx.subscriptionEnd.create({
    data: {
      stripeCustomerId: ids.customerId, stripeSubscriptionId: ids.subscriptionId,
      nextAttemptAt: new Date(Date.now() + pause(1)), // The request makes the first attempt itself.
    },
    select: FIELDS,
  });
}

async function ask(order: OpenSubscriptionEnd): Promise<Outcome> {
  if (!env.STRIPE_SECRET_KEY) return "not_configured";
  try {
    return await endSubscriptions(
      { secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? "" },
      { customerId: order.stripeCustomerId, subscriptionId: order.stripeSubscriptionId },
    );
  } catch (err) {
    return isStripeEgressRefusal(err) ? "refused" : "unread";
  }
}

/** One attempt; true when the end is proven. Never throws: a row that could not be updated is simply asked for again. */
async function attempt(order: OpenSubscriptionEnd): Promise<boolean> {
  const outcome = await ask(order);
  const line = { orderId: order.id, customerDigest: order.stripeCustomerId && idDigest(order.stripeCustomerId), attempts: order.attempts, outcome };
  try {
    if (outcome === "ended") await prisma.subscriptionEnd.deleteMany({ where: { id: order.id } });
    else await prisma.subscriptionEnd.updateMany({ where: { id: order.id }, data: { lastOutcome: outcome } });
  } catch (err) {
    logger.error({ err, ...line }, "subscription end: outcome not stored, it is asked again");
  }
  if (outcome === "ended") logger.info(line, "subscription end: confirmed by the payment provider");
  else logger.error(line, "subscription end: a deleted account may still be charged, trying again");
  return outcome === "ended";
}

/** The attempt of the request, after the commit. It goes on in the background when the answer takes too long. */
export async function endSubscriptionNow(order: OpenSubscriptionEnd | null, waitMs = REQUEST_WAIT_MS): Promise<SubscriptionCancellation> {
  if (!order) return "NONE";
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); });
  const ended = await Promise.race([attempt(order), late]);
  clearTimeout(timer);
  return ended ? "ENDED" : "PENDING";
}

/** Asks again for every order that is due. Several servers may run it: each order is taken by one of them. */
export function runSubscriptionEnds(now = new Date()): Promise<{ ended: number; open: number }> {
  return runWithoutTenant("cron:subscription-end", async () => {
    const result = { ended: 0, open: 0 };
    const due = await prisma.subscriptionEnd.findMany({
      where: { nextAttemptAt: { lte: now } }, orderBy: { nextAttemptAt: "asc" }, take: PER_TICK, select: FIELDS,
    });
    for (const order of due) {
      const attempts = order.attempts + 1;
      const { count } = await prisma.subscriptionEnd.updateMany({
        where: { id: order.id, attempts: order.attempts },
        data: { attempts, nextAttemptAt: new Date(now.getTime() + pause(attempts)) },
      });
      if (count === 0) continue;
      if (await attempt({ ...order, attempts })) result.ended++;
      else result.open++;
    }
    return result;
  });
}

let timer: NodeJS.Timeout | null = null;

export function initSubscriptionEndSweeper(): void {
  if (timer) return;
  let running = false;
  timer = setInterval(() => {
    if (running) return; // a long tick is not started twice
    running = true;
    void runSubscriptionEnds()
      .catch((err) => logger.error({ err }, "subscription end tick failed"))
      .finally(() => { running = false; });
  }, TICK_MS);
  timer.unref();
}

export function stopSubscriptionEndSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
