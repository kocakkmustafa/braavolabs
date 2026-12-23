/**
 * Idle conversation sweep (EK1-04, BRA-393). See conversation-usage.md.
 *
 * A client that never closes its conversation (app killed, chat left) leaves a
 * row that counts against OPEN_CONVERSATION_CAP for ever. This closes an open
 * conversation that was opened, and last asked a model, more than
 * CONVERSATION_IDLE_MS ago. Only the conversation is closed: its calls are
 * never written, so a call left open keeps the total unknown, never zero.
 * Behind WORK_SESSIONS and RUN_RECEIPT_USAGE (both OFF).
 */
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { conversationUsageEnabled } from "./conversation-usage";

export const CONVERSATION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const CONVERSATION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const TENANT_PAGE = 500;
const PAGE = 200;
/** Per tenant and tick; the rest waits for the next tick. */
const MAX_PER_TICK = 5_000;

type SweepOptions = { now?: number; idleMs?: number };

/** Closes one tenant's idle conversations. Returns how many this call closed. */
export async function closeIdleConversations(tenantId: string, opts: SweepOptions = {}): Promise<number> {
  const cutoff = new Date((opts.now ?? Date.now()) - (opts.idleMs ?? CONVERSATION_IDLE_MS));
  const idle: Prisma.ConversationWhereInput = {
    tenantId, closedAt: null, createdAt: { lte: cutoff }, calls: { none: { tenantId, createdAt: { gt: cutoff } } },
  };
  return runWithTenant(tenantId, async () => {
    let closed = 0;
    for (let seen = 0; seen < MAX_PER_TICK;) {
      const page = await tenantTx(tx => tx.conversation.findMany({
        where: idle, select: { id: true }, orderBy: { id: "asc" }, take: PAGE,
      }));
      if (page.length === 0) break;
      seen += page.length;
      let progressed = 0;
      for (const { id } of page) {
        // Re-checked in the write: one closed or used before it is left alone. A call inserted while this
        // write waits for its lock may still precede the close; that call stays recorded and counted.
        progressed += await tenantTx(async tx => {
          const done = await tx.conversation.updateMany({ where: { ...idle, id }, data: { closedAt: new Date() } });
          if (done.count !== 1) return 0;
          await tx.activityLog.create({ data: { tenantId, actor: "system", action: "conversation.close",
            resource: "conversation", resourceId: id, details: { reason: "idle" } } });
          return 1;
        });
      }
      closed += progressed;
      if (progressed === 0 || page.length < PAGE) break;
    }
    return closed;
  });
}

/** Cron entry: every tenant, one tenant context at a time (conversations are tenant-scoped by RLS). */
export function runConversationSweep(opts: SweepOptions & { tenantIds?: readonly string[] } = {}) {
  return runWithoutTenant("cron:conversation-sweep", async () => {
    const result = { tenants: 0, closed: 0, errors: 0 };
    for (let cursor: string | undefined; ;) {
      const page = await prisma.tenant.findMany({
        ...(opts.tenantIds ? { where: { id: { in: [...opts.tenantIds] } } } : {}),
        select: { id: true }, orderBy: { id: "asc" }, take: TENANT_PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const { id } of page) {
        result.tenants++;
        try {
          result.closed += await closeIdleConversations(id, opts);
        } catch (err) {
          result.errors++;
          logger.error({ err, tenantId: id }, "conversation sweep: tenant failed, continuing");
        }
      }
      if (page.length < TENANT_PAGE) break;
      cursor = page[page.length - 1].id;
    }
    if (result.closed || result.errors) logger.info(result, "conversation sweep tick");
    return result;
  });
}

let timer: NodeJS.Timeout | null = null;
let running = false;

/** Off unless the conversation routes are on (conversations exist only then). */
export function initConversationSweep(): void {
  if (timer || !conversationUsageEnabled()) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runConversationSweep()
      .catch(err => logger.error({ err }, "conversation sweep tick failed"))
      .finally(() => { running = false; });
  }, CONVERSATION_SWEEP_INTERVAL_MS);
  timer.unref();
  logger.info("Conversation sweep initialized (1 h tick, 7 day idle window)");
}

export function stopConversationSweep(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
