/**
 * Conversation calls (EK1-04 b, BRA-393). See conversation-usage.md.
 *
 * Chat (POST /research/cascade and /cascade/selected) runs outside any run.
 * With a server-issued conversation id, each provider attempt is written once
 * to `conversation_calls` before it is sent and closed once after it, so a
 * conversation total counts every call exactly once: a late or repeated
 * settlement of the same call is a no-op, and a client retry is a new call
 * (it really reached the provider again). Behind WORK_SESSIONS and
 * RUN_RECEIPT_USAGE (both OFF), like the work-session totals of #773.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { sessionsEnabled } from "../../lib/work-session";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import type { CascadeCallRecorder } from "./cascade.service";

export const conversationUsageEnabled = () => process.env.RUN_RECEIPT_USAGE === "true" && sessionsEnabled();

export interface ConversationActor { tenantId: string; userId: string }

/** Concurrent open conversations per user. */
export const OPEN_CONVERSATION_CAP = 50;
/** Conversations a user may open per rolling 24 hours: rows are retained (no delete), so growth is bounded. */
export const DAILY_CONVERSATION_CAP = 200;

/** Above this many calls the usage is `unreadable` rather than a partial total. */
export const CONVERSATION_CALL_READ_CAP = 1000;

/** Endpoints that cannot charge: the only calls a conversation does not record. */
const FREE_PROVIDERS: ReadonlySet<string> = new Set(["OLLAMA", "LMSTUDIO"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function actorOk(actor: ConversationActor): boolean {
  return typeof actor.tenantId === "string" && actor.tenantId.length > 0
    && typeof actor.userId === "string" && actor.userId.length > 0;
}

const inTenant = <T>(tenantId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
  runWithTenant(tenantId, () => tenantTx(fn));

/** Opens a conversation for the authenticated user. The client only echoes the id. */
export async function openConversation(actor: ConversationActor): Promise<{ id: string }> {
  if (!actorOk(actor)) throw new AppError(401, "Unauthorized");
  const { tenantId, userId } = actor;
  return inTenant(tenantId, async tx => {
    // Bounds next to the per-user rate limit (which fails open without Redis);
    // concurrent opens may pass them by a few (no lock, no raw SQL).
    const open = await tx.conversation.count({ where: { tenantId, ownerUserId: userId, closedAt: null } });
    if (open >= OPEN_CONVERSATION_CAP) throw new AppError(409, "Too many open conversations");
    const recent = await tx.conversation.count({
      where: { tenantId, ownerUserId: userId, createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
    });
    if (recent >= DAILY_CONVERSATION_CAP) throw new AppError(429, "Too many conversations today");
    const created = await tx.conversation.create({ data: { tenantId, ownerUserId: userId }, select: { id: true } });
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "conversation.open", resource: "conversation", resourceId: created.id } });
    return created;
  });
}

/** Closes the actor's conversation once (database time). Repeating it is a no-op. */
export async function closeConversation(actor: ConversationActor, id: string): Promise<{ id: string; closed: true }> {
  if (!actorOk(actor)) throw new AppError(401, "Unauthorized");
  if (!UUID.test(id)) throw new AppError(404, "Conversation not found");
  return inTenant(actor.tenantId, async tx => {
    const where = { tenantId: actor.tenantId, id, ownerUserId: actor.userId };
    const closed = await tx.conversation.updateMany({ where: { ...where, closedAt: null }, data: { closedAt: new Date() } });
    if (closed.count === 0) {
      if (!(await tx.conversation.findFirst({ where, select: { id: true } }))) throw new AppError(404, "Conversation not found");
    } else {
      await tx.activityLog.create({ data: { tenantId: actor.tenantId, actor: actor.userId, action: "conversation.close", resource: "conversation", resourceId: id } });
    }
    return { id, closed: true as const };
  });
}

type Reason = "open" | "call-open" | "unreadable";
export type ConversationUsage =
  | { version: "conversation-usage.v1"; conversationId: string; closed: boolean; status: "unknown"; reason: Reason;
      openCalls: number | null; totalMicroUsd: null; calls: null; tokens: null }
  | { version: "conversation-usage.v1"; conversationId: string; closed: true; status: "matched"; final: true;
      openCalls: 0; totalMicroUsd: string; calls: number; cancelled: number;
      tokens: { inputTokens: string; outputTokens: string } | null };

/** `hold`: the reservation of the same call (spend_session_holds), when the cap was on for it. */
export interface CallRow { state: string; actualMicros: bigint | null; inputTokens: bigint | null; outputTokens: bigint | null;
  hold?: { state: string; actual: bigint | null } }

/** Pure total of one conversation's calls. Only settled calls carry an amount. */
export function matchConversationCalls(conversationId: string, closed: boolean, rows: CallRow[] | null): ConversationUsage {
  const unknown = (reason: Reason, openCalls: number | null): ConversationUsage => ({
    version: "conversation-usage.v1", conversationId, closed, status: "unknown", reason,
    openCalls, totalMicroUsd: null, calls: null, tokens: null,
  });
  if (rows === null) return unknown("unreadable", null);
  let open = 0, calls = 0, cancelled = 0, total = 0n, input = 0n, output = 0n, tokens = true;
  for (const row of rows) {
    if (row.state === "open") { open++; continue; }
    // Two records of one call that disagree: neither amount is shown.
    if (row.hold && (row.hold.state !== row.state || row.hold.actual !== row.actualMicros)) return unknown("unreadable", null);
    if (row.state === "cancelled" && row.actualMicros === null) { cancelled++; continue; }
    if (row.state !== "settled" || row.actualMicros === null || row.actualMicros < 0n) return unknown("unreadable", null);
    calls++;
    total += row.actualMicros;
    if (row.inputTokens === null || row.outputTokens === null) tokens = false;
    else { input += row.inputTokens; output += row.outputTokens; }
  }
  if (!closed) return unknown("open", open);
  if (open > 0) return unknown("call-open", open);
  return {
    version: "conversation-usage.v1", conversationId, closed: true, status: "matched", final: true, openCalls: 0,
    totalMicroUsd: total.toString(), calls, cancelled,
    tokens: tokens ? { inputTokens: input.toString(), outputTokens: output.toString() } : null,
  };
}

/** The actor's conversation total, or null when it is not theirs. One snapshot. */
export async function readConversationUsage(actor: ConversationActor, id: string): Promise<ConversationUsage | null> {
  if (!actorOk(actor) || !UUID.test(id)) return null;
  return runWithTenant(actor.tenantId, () => tenantTx(async tx => {
    const conversation = await tx.conversation.findFirst({
      where: { tenantId: actor.tenantId, id, ownerUserId: actor.userId }, select: { closedAt: true },
    });
    if (!conversation) return null;
    const rows = await tx.conversationCall.findMany({
      where: { tenantId: actor.tenantId, conversationId: id },
      select: { callId: true, state: true, actualMicros: true, inputTokens: true, outputTokens: true },
      orderBy: { callId: "asc" }, take: CONVERSATION_CALL_READ_CAP + 1,
    });
    if (rows.length > CONVERSATION_CALL_READ_CAP) return matchConversationCalls(id, conversation.closedAt !== null, null);
    // MAL-01: the holds of the same calls (same ids). A call made while the cap was off has none.
    const holds = new Map((rows.length === 0 ? [] : await tx.spendSessionHold.findMany({
      where: { tenantId: actor.tenantId, sessionKind: "cascade", callId: { in: rows.map(r => r.callId) } },
      select: { callId: true, state: true, actual: true },
    })).map(h => [h.callId, h]));
    return matchConversationCalls(id, conversation.closedAt !== null, rows.map(r => ({ ...r, hold: holds.get(r.callId) })));
  }, { isolationLevel: "RepeatableRead" }));
}

/**
 * Binds a cascade request to the actor's open conversation. Fails closed: an
 * unknown, foreign or closed conversation refuses the request before any
 * provider call. The returned recorder writes one row per provider attempt.
 */
export async function bindConversation(actor: ConversationActor, id: string): Promise<CascadeCallRecorder> {
  if (!actorOk(actor)) throw new AppError(401, "Unauthorized");
  if (!UUID.test(id)) throw new AppError(404, "Conversation not found");
  const { tenantId } = actor;
  const found = await inTenant(tenantId, tx => tx.conversation.findFirst({
    where: { tenantId, id, ownerUserId: actor.userId }, select: { closedAt: true },
  }));
  if (!found) throw new AppError(404, "Conversation not found");
  if (found.closedAt) throw new AppError(409, "Conversation is closed");
  return conversationRecorder(tenantId, id);
}

export function conversationRecorder(tenantId: string, conversationId: string): CascadeCallRecorder {
  const providers = new Map<string, string>();
  return {
    // Before the send: no row, no call. The trigger share-locks the
    // conversation, so a concurrent close either precedes this (refused) or
    // waits for it (the call is then open and the total stays unknown until it closes).
    async open(provider, model) {
      // Ollama and LM Studio run on the tenant's own machine: no charge, no record.
      if (FREE_PROVIDERS.has(provider)) return null;
      const callId = `cv_${randomUUID()}`;
      try {
        await inTenant(tenantId, tx => tx.conversationCall.create({
          data: { tenantId, callId, conversationId, provider, model, state: "open" },
          select: { callId: true },
        }));
      } catch (err) {
        if (err instanceof Error && /closed or unknown conversation/.test(err.message)) {
          throw new AppError(409, "Conversation is closed");
        }
        throw err;
      }
      providers.set(callId, provider);
      return callId;
    },
    // Closes the call once. A repeated or late close of the same call matches
    // no open row and changes nothing. Never throws: the provider has answered
    // (and charged); failing here would invite a client retry, a second real call.
    // An unknown price, missing usage or an unwritable row leaves the call open,
    // so the total stays unknown instead of wrong.
    async settle(callId, usage) {
      try {
        // The prompt is never empty, so zero input tokens means the provider
        // reported no usage (the client then fills 0/0): unknown, not free.
        // An answer always has output (the JSON envelope), so zero output is missing usage too.
        if (![usage.inputTokens, usage.outputTokens].every(n => Number.isSafeInteger(n) && n > 0)) {
          logger.warn({ callId }, "conversation call usage missing; left open");
          return;
        }
        // The tenant's own CUSTOM endpoint may be a paid service at a price we do not
        // know (a list price matched by model name would be someone else's): stays open.
        if (providers.get(callId) === "CUSTOM") return;
        // Gemini bills thinking tokens the transport does not report: an amount would be low.
        if (providers.get(callId) === "GOOGLE") {
          logger.warn({ callId }, "conversation call usage incomplete (provider); left open");
          return;
        }
        const { settledMicros } = await import("../spend-cap/route-policy");
        const micros = settledMicros(usage.model, usage.inputTokens, usage.outputTokens, usage);
        if (micros === null) {
          logger.warn({ callId }, "conversation call price unknown; left open");
          return;
        }
        await inTenant(tenantId, tx => tx.conversationCall.updateMany({
          where: { tenantId, callId, conversationId, state: "open" },
          data: { state: "settled", actualMicros: micros, inputTokens: BigInt(usage.inputTokens),
            outputTokens: BigInt(usage.outputTokens), closedAt: new Date() },
        }));
      } catch (err) {
        logger.warn({ err, callId }, "conversation call settle failed; left open");
      }
    },
    // Cancelled only when the spend gate or the global Stop refused it before the send (proven no
    // charge). Any other failure may have reached the provider: left open. Never throws.
    async failed(callId, err) {
      try {
        const { SpendBlocked } = await import("../../lib/provider-reservation");
        const { ScopeStopError } = await import("../pipeline/scope-stop-guard");
        if (!(err instanceof SpendBlocked || (err instanceof ScopeStopError && !err.afterSend))) return;
        await inTenant(tenantId, tx => tx.conversationCall.updateMany({
          where: { tenantId, callId, conversationId, state: "open" },
          data: { state: "cancelled", closedAt: new Date() },
        }));
      } catch (e) {
        logger.warn({ err: e, callId }, "conversation call cancel failed; left open");
      }
    },
  };
}
