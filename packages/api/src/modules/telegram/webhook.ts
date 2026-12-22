import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { limitLockWaits } from "./job-store";

// AJS-10 c: Telegram's own webhook call. It proves only that Telegram delivered
// the message to our bot; the text grants nothing. A CREATE_JOB row waits for a
// separate confirmation on the paired phone (confirm.ts).
export const SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** createTelegramJob and telegramGate refuse older events, so older text is not kept. */
export const FRESH_MS = 60_000;
/** A message is stored only while its chat has fewer than this many from the last minute. Parallel deliveries can pass it slightly. */
export const MAX_RECENT = 5;

const telegramNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const absent = z.undefined().optional();
// Only a plain, new, private message written by the account itself. Edits,
// groups, channels, other bots, forwards and inline-bot text do not parse.
const updateSchema = z.object({
  update_id: telegramNumber,
  message: z.object({
    date: telegramNumber,
    chat: z.object({ id: telegramNumber, type: z.literal("private") }),
    from: z.object({ id: telegramNumber, is_bot: z.literal(false) }),
    text: z.string().max(4096),
    forward_origin: absent, forward_date: absent, via_bot: absent, sender_chat: absent,
  }),
}).refine(u => u.message.chat.id === u.message.from.id);

type Command = { operation: "CREATE_JOB"; message: string } | { operation: "STATUS"; message: string; approvalId: string };

/** `/job <what to do>` or `/status <approval id>`; anything else is not for us. */
export function parseCommand(text: string): Command | null {
  if (text.includes("\0") || Buffer.from(text).toString() !== text) return null;
  const job = /^\/job\s([\s\S]+)$/.exec(text)?.[1].trim();
  if (job && job.length <= 4000) return { operation: "CREATE_JOB", message: job };
  const approvalId = /^\/status\s(p16_[a-f0-9-]{36})$/.exec(text.trim())?.[1];
  return approvalId ? { operation: "STATUS", message: text.trim(), approvalId } : null;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** The one tenant that owns the live link of this bot chat, or null. */
export type ChatRoute = (botId: string, chatId: string) => Promise<string | null>;

// Same shape as the Slack team lookup. telegram_links has no system-scope read
// policy yet, so under the restricted runtime role this finds nothing and the
// message is dropped (telegram.md, schema request).
export const routeTelegramChat: ChatRoute = async (botId, chatId) => {
  const link = await runWithoutTenant("Telegram verified chat lookup", () => tenantTx(tx =>
    tx.telegramLink.findFirst({ where: { botId, chatId, revokedAt: null }, select: { tenantId: true } })));
  return link?.tenantId ?? null;
};

/** Stores one verified update; false when it is not ours, not fresh, or already stored. */
export async function storeTelegramUpdate(botId: string, body: unknown, route: ChatRoute = routeTelegramChat): Promise<boolean> {
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) return false;
  const { update_id, message: m } = parsed.data;
  const command = parseCommand(m.text);
  if (!command) return false;
  const updateId = String(update_id);
  const chatId = String(m.chat.id);
  const issuedAt = new Date(m.date * 1000);
  const tenantId = await route(botId, chatId);
  if (!tenantId) return false;
  return runWithTenant(tenantId, () => tenantTx(async tx => {
    await limitLockWaits(tx);
    const link = await tx.telegramLink.findFirst({ where: { tenantId, botId, chatId, senderId: chatId, revokedAt: null } });
    const now = await grantClockIn(tx);
    const age = now.getTime() - issuedAt.getTime();
    // Also rejects an unrepresentable date (NaN age).
    if (!link || !(Math.abs(age) < FRESH_MS) || link.verifiedAt > issuedAt || link.expiresAt <= now) return false;
    // The message cannot name a company, so it must be unambiguous: the only one this account owns.
    const owned = await tx.companyMember.findMany({
      where: { tenantId, userId: link.userId, role: "OWNER" }, select: { companyId: true }, take: 2 });
    if (owned.length !== 1) return false;
    if (await tx.telegramUpdate.count({ where: { tenantId, linkId: link.id,
      receivedAt: { gt: new Date(now.getTime() - FRESH_MS) } } }) >= MAX_RECENT) return false;
    // Telegram repeats a delivery until it gets a 2xx: the first row stands.
    const stored = await tx.telegramUpdate.createMany({ skipDuplicates: true, data: [{
      tenantId, botId, updateId, linkId: link.id, chatType: "private", issuedAt, companyId: owned[0].companyId,
      ...command, taskId: command.operation === "CREATE_JOB" ? `telegram:${botId}:${updateId}` : null,
    }] });
    if (stored.count !== 1) return false;
    // Metadata only: no message text and no Telegram account id.
    await tx.activityLog.create({ data: { tenantId, actor: link.userId, action: "telegram.update_stored",
      resource: "telegram_update", resourceId: updateId, details: { operation: command.operation } } });
    return true;
  }));
}

/** Mount under systemScope and after a JSON parser. */
export function telegramWebhook(options: { botId: string; secret: string; route?: ChatRoute }): RequestHandler {
  const expected = digest(options.secret);
  return (req, res) => {
    if (!timingSafeEqual(digest(req.get(SECRET_HEADER) ?? ""), expected)) {
      res.sendStatus(401);
      return;
    }
    // Everything verified answers 200, or Telegram would repeat a message we
    // will never accept. Only a failed store asks for another delivery.
    storeTelegramUpdate(options.botId, req.body, options.route).then(() => res.sendStatus(200), () => res.sendStatus(503));
  };
}
