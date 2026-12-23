import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { redis } from "../../lib/redis";
import { currentTenantId, runWithTenant } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { limitLockWaits } from "./job-store";
import { holdOwner, holdTenant, onlyOwnedCompany } from "./ownership";
import { linkStands, livePhoneSession } from "./phone-session";

// AJS-10: a link binds one private chat to one account. The live phone session asks for a code,
// the person sends it to the bot from the chat, and only then the link exists. The code proves the
// account to the chat and the chat to the account; it is good once, for five minutes, and a new
// one replaces it. It is kept only as a hash.

/** How long a link lasts. It ends earlier when its account signs out, changes its password or unlinks. */
export const LINK_MS = 30 * 24 * 60 * 60_000;
export const CODE_SECONDS = 300;
export const codeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const hash = (code: string) => createHash("sha256").update(code).digest("hex");
const codeKey = (botId: string, code: string) => `telegram:link:${botId}:${hash(code)}`;
const newestKey = (botId: string, userId: string) => `telegram:link-newest:${botId}:${userId}`;

/** A code for the live phone session of a person who alone owns exactly one company, else null. */
export async function issueLinkCode(botId: string, actor: Scope): Promise<string | null> {
  if (currentTenantId() !== actor.tenantId) return null;
  const allowed = await tenantTx(async tx => {
    await limitLockWaits(tx);
    const companyId = await onlyOwnedCompany(tx, actor.tenantId, actor.userId);
    return companyId !== null && await holdOwner(tx, actor.tenantId, companyId, actor.userId);
  });
  if (!allowed) return null;
  const code = randomBytes(32).toString("base64url");
  await redis.set(codeKey(botId, code), JSON.stringify(actor), "EX", CODE_SECONDS);
  await redis.set(newestKey(botId, actor.userId), hash(code), "EX", CODE_SECONDS);
  return code;
}

/** Spends the code. The account it was given to, or null for an unknown, used, replaced or expired one. */
async function takeCode(botId: string, code: string): Promise<Scope | null> {
  const stored = await redis.getdel(codeKey(botId, code));
  if (!stored) return null;
  const actor = scopeSchema.safeParse(JSON.parse(stored));
  return actor.success && await redis.get(newestKey(botId, actor.data.userId)) === hash(code) ? actor.data : null;
}

class ChatTaken extends Error {}

/**
 * Links the chat that sent the code. Ends the account's earlier link and a link the chat had in the
 * same tenant. A chat that is linked in another tenant keeps that link: its owner sends /unlink first.
 */
export async function redeemLinkCode(
  botId: string, pairing: AuthorityTransaction, code: string, chatId: string, sentAt: Date,
): Promise<"linked" | "chatTaken" | null> {
  const actor = await takeCode(botId, code);
  if (!actor) return null;
  const { tenantId, userId, sessionId } = actor;
  return runWithTenant(tenantId, () => tenantTx(async tx => {
    await limitLockWaits(tx);
    const companyId = await onlyOwnedCompany(tx, tenantId, userId);
    if (!companyId || !await holdOwner(tx, tenantId, companyId, userId) || !await livePhoneSession(pairing, actor)) return null;
    const now = await grantClockIn(tx);
    await tx.telegramLink.updateMany({
      where: { tenantId, botId, revokedAt: null, OR: [{ userId }, { chatId }] }, data: { revokedAt: now } });
    const made = await tx.telegramLink.createMany({ skipDuplicates: true, data: [{
      tenantId, botId, chatId, senderId: chatId, userId, phoneSessionId: sessionId,
      // Telegram dates a message in whole seconds, so the next one may carry the same second as this.
      verifiedAt: new Date(Math.min(sentAt.getTime(), now.getTime())), expiresAt: new Date(now.getTime() + LINK_MS),
    }] });
    // Also rolls back the revocations above.
    if (made.count !== 1) throw new ChatTaken();
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.linked", resource: "telegram_link" } });
    return "linked" as const;
  })).catch((error: unknown) => {
    if (error instanceof ChatTaken) return "chatTaken" as const;
    throw error;
  });
}

/** The person's own current link, or null. */
export async function readLink(botId: string, pairing: AuthorityTransaction, account: Pick<Scope, "tenantId" | "userId">) {
  const { tenantId, userId } = account;
  const link = await tenantTx(async tx => tx.telegramLink.findFirst({
    where: { tenantId, botId, userId, revokedAt: null, expiresAt: { gt: await grantClockIn(tx) } },
    orderBy: { verifiedAt: "desc" }, select: { phoneSessionId: true, verifiedAt: true, expiresAt: true } }));
  return link && await linkStands(pairing, { tenantId, userId, sessionId: link.phoneSessionId })
    ? { linkedAt: link.verifiedAt, expiresAt: link.expiresAt } : null;
}

/** Ends the links the filter names inside the tenant; true when there was one. */
export async function unlink(
  botId: string, tenantId: string, owner: { userId: string } | { chatId: string; verifiedAt: { lte: Date } },
): Promise<boolean> {
  return tenantTx(async tx => {
    await limitLockWaits(tx);
    if (!await holdTenant(tx, tenantId)) return false;
    const where = { tenantId, botId, revokedAt: null, ...owner };
    const links = await tx.telegramLink.findMany({ where, select: { userId: true } });
    if (!links.length) return false;
    const ended = await tx.telegramLink.updateMany({ where, data: { revokedAt: await grantClockIn(tx) } });
    if (!ended.count) return false;
    await tx.activityLog.create({ data: { tenantId, actor: links[0].userId, action: "telegram.unlinked", resource: "telegram_link" } });
    return true;
  });
}
