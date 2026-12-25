import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { redis } from "../../lib/redis";
import { currentTenantId, runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { sameSessionVersion, signOutEverywhereEnabled } from "../../lib/session-version";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { limitLockWaits } from "./job-store";
import { holdOwner, holdTenant, onlyOwnedCompany } from "./ownership";
import { linkStands, livePhoneSession, phoneSessionLeft } from "./phone-session";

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
const unlinkedKey = (botId: string, chatId: string) => `telegram:unlinked:${botId}:${chatId}`;
/** The shared client waits for a lost Redis. A webhook or a transaction with locks must not: it fails, and may be asked again. */
export async function soon<T>(answer: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([answer, new Promise<never>((_, no) => { timer = setTimeout(no, 2_000, new Error("Redis did not answer")); })]);
  } finally { clearTimeout(timer); }
}
/** Until the transaction ends, one at a time for this name. */
const hold = (tx: Prisma.TransactionClient, name: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
/** One code, link or unlink of the account at a time. Order: tenant, account, chat. */
const holdAccount = (tx: Prisma.TransactionClient, botId: string, userId: string) => hold(tx, `telegram-link:${botId}:${userId}`);
const holdChat = (tx: Prisma.TransactionClient, botId: string, chatId: string) => hold(tx, `telegram-chat:${botId}:${chatId}`);

/**
 * A code for the live phone session of a person who alone owns exactly one company, else "company".
 * It is spent only while that session lives, so `seconds` ends with it. Null: the session is over.
 * `signedIn` is the number the asking session was issued under (GUV-02).
 */
export async function issueLinkCode(
  botId: string, pairing: AuthorityTransaction, actor: Scope, signedIn?: number | null,
): Promise<{ code: string; seconds: number } | "company" | null> {
  if (currentTenantId() !== actor.tenantId) return null;
  const allowed = await tenantTx(async tx => {
    await limitLockWaits(tx);
    const companyId = await onlyOwnedCompany(tx, actor.tenantId, actor.userId);
    if (companyId === null || !await holdOwner(tx, actor.tenantId, companyId, actor.userId)) return null;
    return { number: await sessionNumber(tx, actor) };
  });
  if (!allowed) return "company";
  // Signed out on all devices since this request came in.
  if (allowed.number !== undefined && !sameSessionVersion(signedIn ?? undefined, allowed.number)) return null;
  const seconds = Math.min(CODE_SECONDS, Math.floor(await phoneSessionLeft(pairing, actor) / 1000));
  if (seconds < 1) return null;
  const code = randomBytes(32).toString("base64url");
  // Under the lock, so that a code given out earlier is not being spent at this moment.
  await tenantTx(async tx => {
    await limitLockWaits(tx);
    await holdAccount(tx, botId, actor.userId);
    await soon(redis.set(codeKey(botId, code), JSON.stringify({ ...actor, ...allowed }), "EX", seconds));
    await soon(redis.set(newestKey(botId, actor.userId), hash(code), "EX", CODE_SECONDS));
  });
  return { code, seconds };
}

/**
 * Spends the code. The account it was given to, or null for an unknown, used, replaced or expired one.
 * `giveBack` is for a store that failed: Telegram delivers the message again, and the code must still be there.
 */
async function takeCode(botId: string, code: string): Promise<{ actor: Scope; number: unknown; giveBack: () => Promise<unknown> } | null> {
  const key = codeKey(botId, code);
  const until = Date.now() + await soon(redis.pttl(key));
  const stored = await soon(redis.get(key));
  if (!stored) return null;
  const { number, ...given } = JSON.parse(stored) as Record<string, unknown>;
  const actor = scopeSchema.safeParse(given);
  if (!actor.success || await soon(redis.get(newestKey(botId, actor.data.userId))) !== hash(code)) return null;
  // Spent here, by one caller only. What can fail above leaves the code as it is.
  if (await soon(redis.getdel(key)) !== stored) return null;
  return { actor: actor.data, number, giveBack: async () => {
    const left = until - Date.now();
    if (left > 0) await soon(redis.set(key, stored, "PX", left, "NX"));
  } };
}

/** The number the person's sessions have now (GUV-02); undefined while the switch is off. The caller holds the user row. */
async function sessionNumber(tx: Prisma.TransactionClient, { tenantId, userId }: Scope): Promise<number | undefined> {
  if (!signOutEverywhereEnabled()) return undefined;
  return (await tx.user.findFirst({ where: { id: userId, tenantId }, select: { tokenVersion: true } }))?.tokenVersion ?? 0;
}

class ChatTaken extends Error {}

/**
 * Links the chat that sent the code. Ends the account's earlier link and a link the chat had in the
 * same tenant. A chat that is linked in another tenant keeps that link: its owner sends /unlink first.
 */
export async function redeemLinkCode(
  botId: string, pairing: AuthorityTransaction, code: string, chatId: string, sentAt: Date, updateId: number,
): Promise<"linked" | "chatTaken" | null> {
  const taken = await takeCode(botId, code);
  if (!taken) return null;
  const { actor, number, giveBack } = taken;
  const { tenantId, userId, sessionId } = actor;
  return runWithTenant(tenantId, () => tenantTx(async tx => {
    await limitLockWaits(tx);
    const companyId = await onlyOwnedCompany(tx, tenantId, userId);
    if (!companyId || !await holdOwner(tx, tenantId, companyId, userId) || !await livePhoneSession(pairing, actor)) return null;
    // A code from before a sign-out on all devices is over, also when its phone session could not be ended.
    const current = await sessionNumber(tx, actor);
    if (current !== undefined && !sameSessionVersion(number, current)) return null;
    // One at a time per account: two codes spent at once must not leave two links.
    await holdAccount(tx, botId, userId);
    // An unlink since the code was taken, or a newer code, wins.
    if (await soon(redis.get(newestKey(botId, userId))) !== hash(code)) return null;
    // So does an /unlink that this chat wrote after this message: Telegram may deliver them the other way round.
    // An /unlink that comes now waits for this transaction and then finds the link.
    await holdChat(tx, botId, chatId);
    if (Number(await soon(redis.get(unlinkedKey(botId, chatId)))) > updateId) return null;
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
  })).catch(async (error: unknown) => {
    if (error instanceof ChatTaken) return "chatTaken" as const;
    await giveBack().catch(() => {});
    throw error;
  });
}

/** Remembers that the chat wrote /unlink, for a code message that is older and still comes (again). It is fresh for a minute only. */
export async function noteUnlink(botId: string, chatId: string, updateId: number) {
  const key = unlinkedKey(botId, chatId);
  await runWithoutTenant("Telegram chat unlink", () => tenantTx(async tx => {
    await limitLockWaits(tx);
    await holdChat(tx, botId, chatId);
    // A repeat of an earlier /unlink does not take back a later one.
    await soon(redis.set(key, Math.max(updateId, Number(await soon(redis.get(key)))), "EX", 120));
  }));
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

/**
 * Ends the links the filter names inside the tenant; true when there was one. A code that was given
 * out before is dead too, also when the account had no link yet. If that cannot be done nothing is
 * ended, and the caller may try again.
 */
export async function unlink(
  botId: string, tenantId: string, owner: { userId: string } | { chatId: string; verifiedAt: { lte: Date } },
): Promise<boolean> {
  return tenantTx(async tx => {
    await limitLockWaits(tx);
    if (!await holdTenant(tx, tenantId)) return false;
    const where = { tenantId, botId, revokedAt: null, ...owner };
    const userId = "userId" in owner ? owner.userId : (await tx.telegramLink.findFirst({ where, select: { userId: true } }))?.userId;
    if (!userId) return false;
    await holdAccount(tx, botId, userId);
    await soon(redis.del(newestKey(botId, userId)));
    const ended = await tx.telegramLink.updateMany({ where: { ...where, userId }, data: { revokedAt: await grantClockIn(tx) } });
    if (!ended.count) return false;
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.unlinked", resource: "telegram_link" } });
    return true;
  });
}
