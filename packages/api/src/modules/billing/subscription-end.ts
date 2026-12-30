/**
 * Ends the web subscriptions of a deleted account at the payment provider: at once, no further charge, no refund.
 *
 * The order is a row of `subscription_ends`, written in the transaction that deletes the workspace. The request then tries
 * once and does not wait long; what is not confirmed by then is tried again here until the provider proves the end, also
 * after a restart. The row holds the id of the deleted workspace and the provider's own ids, no person. It goes with a
 * confirmation that is at least an hour younger than the deletion (LOOK_AGAIN_MS). A row that stays longer is the
 * operator's list of what may still be charged: docs/runbooks/subscription-end.md.
 *
 * Store subscriptions are not touched: only the person can cancel those, in the store.
 */
import type { Prisma } from "@prisma/client";
import { endSubscriptions, type EndAnswer, type SubscriptionIds } from "@ai-company-os/integrations";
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
/** The provider finds a customer that we did not record by a search that can be behind by up to an hour. */
const LOOK_AGAIN_MS = 65 * MINUTE;
/** A checkout page closes by itself 24 hours after it was made, so none from before the deletion is open then. */
const PAGES_CLOSED_MS = 25 * 60 * MINUTE;
type Outcome = EndAnswer | "not_configured";

export interface OpenSubscriptionEnd {
  id: string;
  tenantId: string;
  createdAt: Date;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  attempts: number;
}
const FIELDS = { id: true, tenantId: true, createdAt: true, stripeCustomerId: true, stripeSubscriptionId: true, attempts: true } as const;

/**
 * Call in the transaction that deletes the workspace. A customer without a subscription on record is asked about too: the
 * notice of a payment may still be on its way. Null, and nothing is written, when the provider never knew the workspace.
 */
export async function recordSubscriptionEnd(
  tx: Prisma.TransactionClient, tenantId: string, ids: SubscriptionIds,
): Promise<OpenSubscriptionEnd | null> {
  if (!ids.customerId && !ids.subscriptionId) return null;
  return tx.subscriptionEnd.create({
    data: {
      tenantId, stripeCustomerId: ids.customerId, stripeSubscriptionId: ids.subscriptionId,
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
      { tenantId: order.tenantId, customerId: order.stripeCustomerId, subscriptionId: order.stripeSubscriptionId },
    );
  } catch {
    return "unread";
  }
}

/**
 * One attempt; true when nothing the provider knows of runs any more. Never throws: a row that could not be updated is simply
 * asked for again.
 */
async function attempt(order: OpenSubscriptionEnd, now = new Date()): Promise<boolean> {
  const outcome = await ask(order);
  const age = now.getTime() - order.createdAt.getTime();
  const ended = outcome === "ended" || (outcome === "pages_open" && age >= PAGES_CLOSED_MS);
  const settled = ended && age >= LOOK_AGAIN_MS;
  const line = { orderId: order.id, customerDigest: order.stripeCustomerId && idDigest(order.stripeCustomerId), attempts: order.attempts, outcome };
  try {
    if (settled) await prisma.subscriptionEnd.deleteMany({ where: { id: order.id } });
    else {
      const nextAttemptAt = ended ? { nextAttemptAt: new Date(order.createdAt.getTime() + LOOK_AGAIN_MS) } : {};
      await prisma.subscriptionEnd.updateMany({ where: { id: order.id }, data: { lastOutcome: outcome, ...nextAttemptAt } });
    }
  } catch (err) {
    logger.error({ err, ...line }, "subscription end: outcome not stored, it is asked again");
  }
  if (ended) logger.info({ ...line, settled }, "subscription end: confirmed by the payment provider");
  else logger.error(line, "subscription end: a deleted account may still be charged, trying again");
  return ended;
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
      if (await attempt({ ...order, attempts }, now)) result.ended++;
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
