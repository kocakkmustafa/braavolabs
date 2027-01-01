/**
 * Whose a store purchase is, carried by the purchase itself. The phone app sends the token with the purchase
 * (Apple: appAccountToken, Google: obfuscatedAccountId) and the store gives it back with every answer about it.
 *
 * Both sides make the same token: SHA-256 of "braavo.purchase-account.v1\n<tenantId>\n<userId>", the first 16 bytes as
 * a version 8 UUID in lower case. It names nobody to a reader who does not know both ids. It is never stored or logged.
 *
 * Behind IAP_ACCOUNT_TOKEN_CHECK, off by default. A purchase without a token (an older app, the store's own page,
 * Family Sharing) is treated as if the switch were off.
 */
import crypto from "node:crypto";
import type { AppleHistoryPeriod, VerifiedReceipt } from "./apple";

export const accountTokenCheck = (): boolean => process.env.IAP_ACCOUNT_TOKEN_CHECK === "true";

/** What the store's answer adds to a receipt: the token, or nothing at all when the purchase has none. */
export const carriedToken = (value: unknown): { accountToken?: string } =>
  typeof value === "string" && value ? { accountToken: value } : {};

export function purchaseAccountToken(tenantId: string, userId: string): string {
  const bytes = crypto.createHash("sha256").update(`braavo.purchase-account.v1\n${tenantId}\n${userId}`, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

// Apple gives a UUID back in capitals.
const names = (token: string, tenantId: string, userId: string) => token.toLowerCase() === purchaseAccountToken(tenantId, userId);

/** A person hands in a purchase: it names another person or another workspace. The phone app decides the same way. */
export const isOthersPurchase = (verified: VerifiedReceipt, tenantId: string, userId: string): boolean =>
  accountTokenCheck() && verified.accountToken !== undefined && !names(verified.accountToken, tenantId, userId);

/** The client or a transaction of it. */
interface Reader {
  user: { findMany(args: { where: { tenantId: string }; select: { id: true } }): PromiseLike<Array<{ id: string }>> };
  activityLog: {
    findMany(args: {
      where: { tenantId: string; action: string; resourceId: string }; distinct: ["actor"]; select: { actor: true };
    }): PromiseLike<Array<{ actor: string }>>;
  };
}

type Owner = { tenantId: string; subscriptionId: string };

/**
 * The token names somebody outside the workspace that has this purchase. Whoever is a member counts, and whoever once
 * handed this purchase in: a buyer may delete their account while the workspace keeps what it pays for.
 */
export async function isForAnotherWorkspace(db: Reader, { tenantId, subscriptionId }: Owner, token: string | undefined): Promise<boolean> {
  if (!accountTokenCheck() || token === undefined) return false;
  const members = await db.user.findMany({ where: { tenantId }, select: { id: true } });
  // A workspace always has a member. None in sight means that they cannot be read here, and that decides nothing.
  if (members.length === 0) throw new Error("Members of the workspace are not visible");
  if (members.some(({ id }) => names(token, tenantId, id))) return false;
  const buyers = await db.activityLog.findMany({
    where: { tenantId, action: "billing.iap.verified", resourceId: subscriptionId }, distinct: ["actor"], select: { actor: true },
  });
  return !buyers.some(({ actor }) => names(token, tenantId, actor));
}

/**
 * The store reports on a purchase this workspace has: what runs now was bought for somebody outside it (one store
 * account, two Braavo accounts), so it gives this workspace nothing. Only what would GIVE a right is asked about here:
 * an end or a pause is taken as the store reports it, except that an App Store chain is one row for all its purchases, so
 * there the end of somebody else's never ends a paid time of this workspace that the history shows (`ownPaidTime`).
 */
export const runsForAnotherWorkspace = async (db: Reader, owner: Owner, verified: VerifiedReceipt): Promise<boolean> =>
  (verified.status === "active" || verified.status === "in_grace_period") && isForAnotherWorkspace(db, owner, verified.accountToken);

/**
 * What the App Store's history says about the paid time this workspace has in such a chain. A payment that names somebody
 * else is not looked at. Seats bought later are payments of their own with the same end, so the time is given back only
 * when all of them are. Null: the history does not tell.
 */
export async function ownPaidTime(db: Reader, owner: Owner, history: AppleHistoryPeriod[] | null): Promise<"paid" | "refunded" | null> {
  let own = 0;
  for (const { accountToken, refunded } of history ?? []) {
    if (await isForAnotherWorkspace(db, owner, accountToken)) continue;
    if (!refunded) return "paid";
    own += 1;
  }
  return own > 0 ? "refunded" : null;
}

/**
 * What such a report says to the workspace: its own paid time, which nothing extends. An App Store chain is one row for
 * all its purchases, so without this a right whose payment was being retried would never be closed.
 */
export const ownPeriodOnly = (verified: VerifiedReceipt, row: { status: string; expiresAt: Date }): VerifiedReceipt => ({
  ...verified,
  // A row that is closed already keeps the way it was closed.
  status: row.status === "revoked" || row.status === "paused" ? row.status : "expired",
  expiresAt: row.expiresAt,
  autoRenew: false,
});
