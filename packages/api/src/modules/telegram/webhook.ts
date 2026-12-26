import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { redis } from "../../lib/redis";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { approvalsWait } from "../approval/wait-switch";
import { telegramGate } from "./gate";
import { telegramGateStore } from "./gate-store";
import { limitLockWaits } from "./job-store";
import { CONFIRM_MS } from "./jobs";
import { codeSchema, noteUnlink, redeemLinkCode, soon, unlink } from "./links";
import { onlyOwnedCompany } from "./ownership";
import { linkStands } from "./phone-session";
import { telegramReply, type ReplyKey } from "./replies";

// AJS-10 c: Telegram's own webhook call. It proves only that Telegram delivered
// the message to our bot; the text grants nothing. A CREATE_JOB row waits for a
// separate confirmation on the paired phone (confirm.ts), an APPROVED or REJECTED
// row for a signature there (gate.ts).
export const SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** An older message is not taken in, so a backlog after an outage asks for nothing. */
export const FRESH_MS = 60_000;
/** A message is stored only while its chat has fewer than this many from the last minute. Parallel deliveries can pass it slightly. */
export const MAX_RECENT = 5;
/** Answers without a stored row (help, last job, too late, refused) that one linked chat gets in a minute; then silence. */
export const MAX_ANSWERS = 20;

const telegramNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const absent = z.undefined().optional();
// Only a plain, new, private message written by the account itself. Edits,
// groups, channels, other bots, forwards and inline-bot text do not parse.
const updateSchema = z.object({
  update_id: telegramNumber,
  message: z.object({
    date: telegramNumber,
    chat: z.object({ id: telegramNumber, type: z.literal("private") }),
    from: z.object({ id: telegramNumber, is_bot: z.literal(false), language_code: z.unknown().optional() }),
    text: z.string().max(4096),
    forward_origin: absent, forward_date: absent, via_bot: absent, sender_chat: absent,
  }),
}).refine(u => u.message.chat.id === u.message.from.id);

type Stored = { operation: "CREATE_JOB"; message: string }
  | { operation: "STATUS" | "APPROVED" | "REJECTED"; message: string; approvalId: string };
type Command = Stored | { operation: "LINK"; code: string } | { operation: "UNLINK" } | { operation: "LAST_JOB" } | { operation: "HELP" };
const APPROVAL = { "/status": "STATUS", "/approve": "APPROVED", "/reject": "REJECTED" } as const;

/** What the text asks for. Anything unknown, also a command with a wrong value, is HELP. */
export function parseCommand(text: string): Command {
  if (text.includes("\0") || Buffer.from(text).toString() !== text) return { operation: "HELP" };
  const job = /^\/job\s([\s\S]+)$/.exec(text)?.[1].trim();
  if (job && job.length <= 4000) return { operation: "CREATE_JOB", message: job };
  const line = text.trim();
  if (line === "/unlink") return { operation: "UNLINK" };
  if (line === "/status") return { operation: "LAST_JOB" };
  const [, name, approvalId] = /^(\/status|\/approve|\/reject)\s(p16_[a-f0-9-]{36})$/.exec(line) ?? [];
  if (name) return { operation: APPROVAL[name as keyof typeof APPROVAL], message: line, approvalId };
  const code = codeSchema.safeParse(/^\/start\s(\S+)$/.exec(line)?.[1]);
  return code.success ? { operation: "LINK", code: code.data } : { operation: "HELP" };
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** The one tenant that owns the live link of this bot chat, or null. */
export type ChatRoute = (botId: string, chatId: string) => Promise<string | null>;

// Same shape as the Slack team lookup. Under the restricted runtime role the
// telegram_lookup policy lets this system-scope read see the links of all tenants.
export const routeTelegramChat: ChatRoute = async (botId, chatId) => {
  const link = await runWithoutTenant("Telegram verified chat lookup", () => tenantTx(tx =>
    tx.telegramLink.findFirst({ where: { botId, chatId, revokedAt: null }, select: { tenantId: true } })));
  return link?.tenantId ?? null;
};

export type TelegramIntake = {
  botId: string;
  /** The pairing executor. Without it no link can be proven to stand, so nothing is taken in or answered. */
  pairing: AuthorityTransaction | undefined;
  route?: ChatRoute;
};

/**
 * Handles one verified update; the answer for its chat, or null for silence. A chat without a
 * standing link gets silence for everything but a valid link code, so nobody learns which chats,
 * codes or accounts exist.
 */
export async function handleTelegramUpdate(
  { botId, pairing, route = routeTelegramChat }: TelegramIntake, body: unknown,
): Promise<{ chatId: number; key: ReplyKey; language: unknown } | null> {
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success || !pairing) return null;
  const { update_id, message: m } = parsed.data;
  const issuedAt = new Date(m.date * 1000);
  if (Number.isNaN(issuedAt.getTime())) return null;
  const chatId = String(m.chat.id);
  const command = parseCommand(m.text);
  const answer = async (): Promise<ReplyKey | null> => {
    if (command.operation === "LINK") {
      return Math.abs(Date.now() - issuedAt.getTime()) < FRESH_MS ? redeemLinkCode(botId, pairing, command.code, chatId, issuedAt, update_id) : null;
    }
    if (command.operation === "UNLINK") await noteUnlink(botId, chatId, update_id);
    const tenantId = await route(botId, chatId);
    if (!tenantId) return null;
    return runWithTenant(tenantId, async () => {
      // Also ends a link that no longer stands, so its chat can be linked elsewhere. A repeated
      // delivery cannot end a link made after the message.
      if (command.operation === "UNLINK") {
        return await unlink(botId, tenantId, { chatId, verifiedAt: { lte: issuedAt } }) ? "unlinked" : null;
      }
      return linkedCommand({ botId, pairing, tenantId, chatId, updateId: String(update_id), issuedAt }, command);
    });
  };
  const key = await answer();
  return key && { chatId: m.chat.id, key, language: m.from.language_code };
}

type Arrived = { botId: string; pairing: AuthorityTransaction; tenantId: string; chatId: string; updateId: string; issuedAt: Date };

async function linkedCommand(
  { botId, pairing, tenantId, chatId, updateId, issuedAt }: Arrived, command: Exclude<Command, { operation: "LINK" | "UNLINK" }>,
): Promise<ReplyKey | null> {
  const found = await tenantTx(async tx => {
    const link = await tx.telegramLink.findFirst({ where: { tenantId, botId, chatId, senderId: chatId, revokedAt: null } });
    const now = await grantClockIn(tx);
    return link && link.verifiedAt <= issuedAt && link.expiresAt > now ? { link, age: now.getTime() - issuedAt.getTime() } : null;
  });
  if (!found) return null;
  const { link } = found;
  const { userId } = link;
  // Looked up before the age counts: a late repeat of a message that is stored is not "send it again".
  const answerOnly = command.operation === "HELP" || command.operation === "LAST_JOB" || (!(Math.abs(found.age) < FRESH_MS) &&
    !await tenantTx(tx => tx.telegramUpdate.count({ where: { tenantId, botId, updateId } })));
  if (answerOnly && !await mayAnswer(botId, chatId)) return null;
  if (!await linkStands(pairing, { tenantId, userId, sessionId: link.phoneSessionId })) return null;
  if (command.operation === "HELP") return "help";
  if (command.operation === "LAST_JOB") return lastJob(botId, tenantId, link.id);
  if (answerOnly) return "stale";

  const refused = await tenantTx(async (tx): Promise<ReplyKey | "repeated" | null> => {
    await limitLockWaits(tx);
    const now = await grantClockIn(tx);
    // Telegram repeats a delivery until it gets a 2xx: the first row stands.
    if (await tx.telegramUpdate.count({ where: { tenantId, botId, updateId } })) return "repeated";
    // The message cannot name a company, so it must be unambiguous: the only one this account owns.
    const companyId = await onlyOwnedCompany(tx, tenantId, userId);
    if (!companyId) return "oneCompany";
    if (await tx.telegramUpdate.count({ where: { tenantId, linkId: link.id,
      receivedAt: { gt: new Date(now.getTime() - FRESH_MS) } } }) >= MAX_RECENT) return "tooMany";
    const stored = await tx.telegramUpdate.createMany({ skipDuplicates: true, data: [{
      tenantId, botId, updateId, linkId: link.id, chatType: "private", issuedAt, companyId,
      ...command, taskId: command.operation === "CREATE_JOB" ? `telegram:${botId}:${updateId}` : null,
    }] });
    if (stored.count !== 1) return "repeated";
    // Metadata only: no message text and no Telegram account id.
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.update_stored",
      resource: "telegram_update", resourceId: updateId, details: { operation: command.operation } } });
    return null;
  });
  if (refused && refused !== "repeated") return await mayAnswer(botId, chatId) ? refused : null;
  if (command.operation !== "STATUS") {
    if (!refused) return command.operation !== "CREATE_JOB" ? "decisionReceived" : approvalsWait() ? "jobWaits" : "jobReceived";
    // The first answer may be lost, and the message may be long settled: say how it stands now.
    if (!await mayAnswer(botId, chatId)) return null;
    if (command.operation === "CREATE_JOB") return lastJob(botId, tenantId, link.id, updateId);
    return await tenantTx(tx => tx.telegramUpdate.count({ where: { tenantId, botId, updateId, consumedAt: null,
      issuedAt: { gt: new Date(Date.now() - CONFIRM_MS) } } })) ? "decisionReceived" : null;
  }
  // The first delivery was answered or its request failed; the event is good once.
  if (refused) return null;
  if (await telegramGate(telegramGateStore({ botId, transaction: pairing }), updateId)) return "statusPending";
  // The gate answers null for a failure too. Only its stored outcome says that no approval waits.
  const event = await tenantTx(tx => tx.telegramUpdate.findFirst({ where: { tenantId, botId, updateId }, select: { outcome: true } }));
  return event?.outcome === "status_none" ? "statusNone" : "statusUnclear";
}

async function mayAnswer(botId: string, chatId: string) {
  const key = `telegram:answers:${botId}:${chatId}`;
  // One step, so the counter always has its end.
  const [error, count] = (await soon(redis.multi().set(key, 0, "EX", 60, "NX").incr(key).exec()))?.[1] ?? [];
  if (error || typeof count !== "number") throw error ?? new Error("No answer count");
  return count <= MAX_ANSWERS;
}

/** How the last job of the link stands, or the one of the given message. */
async function lastJob(botId: string, tenantId: string, linkId: string, updateId?: string): Promise<ReplyKey> {
  return tenantTx(async tx => {
    const job = await tx.telegramUpdate.findFirst({ where: { tenantId, botId, linkId, updateId, operation: "CREATE_JOB" },
      orderBy: { receivedAt: "desc" }, select: { issuedAt: true, consumedAt: true, outcome: true } });
    if (!job) return "help";
    if (!job.consumedAt) {
      if (approvalsWait()) return "jobWaits";
      return (await grantClockIn(tx)).getTime() - job.issuedAt.getTime() < CONFIRM_MS ? "jobReceived" : "jobNotStarted";
    }
    if (job.outcome === "started" || job.outcome === "start_replayed") return "jobStarted";
    // authority_refused says nothing about an earlier try, as in /confirm.
    return job.outcome === "start_refused" || job.outcome === "declined" ?"jobNotStarted" : "jobUnclear";
  });
}

/** Mount under systemScope and after a JSON parser. */
export function telegramWebhook(options: { secret: string } & Omit<TelegramIntake, "pairing">,
  pairing: () => AuthorityTransaction | undefined): RequestHandler {
  const expected = digest(options.secret);
  return (req, res) => {
    if (!timingSafeEqual(digest(req.get(SECRET_HEADER) ?? ""), expected)) {
      res.sendStatus(401);
      return;
    }
    // Everything verified answers 200, or Telegram would repeat a message we
    // will never accept. Only a failed store asks for another delivery. The reply
    // travels in this answer (Telegram runs a method named there), so the API needs
    // no bot token and calls nobody.
    handleTelegramUpdate({ botId: options.botId, route: options.route, pairing: pairing() }, req.body).then(reply => {
      if (!reply) res.sendStatus(200);
      else res.json({ method: "sendMessage", chat_id: reply.chatId, text: telegramReply(reply.key, reply.language) });
    }).catch(() => { res.sendStatus(503); });
  };
}
