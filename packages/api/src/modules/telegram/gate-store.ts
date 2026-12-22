import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import type { TelegramAuthority } from "./gate";
import { botIdSchema, LOCK_TIMEOUT_MS } from "./job-store";

// ENT-05: durable `take` and `current` for telegramGate over telegram_updates
// and telegram_links. Only telegramGate calls it, and that stays test-only. The
// paired decision itself runs as aicos_pairing, which has no grant on these two
// tables yet, so one production role cannot run the whole gate (telegram.md).
type LinkRow = {
  link_id: string; bot_id: string; chat_id: string; sender_id: string; tenant_id: string; user_id: string;
  phone_session_id: string; verified_at: Date; expires_at: Date; revoked_at: Date | null;
};
type EventRow = LinkRow & { update_id: string; chat_type: string; issued_at: Date; approval_id: string; operation: string };

const linkId = z.string().uuid();

// telegramGate parses this strictly: a revoked link fails its schema.
const ownerOf = (r: LinkRow) => ({
  bindingId: r.link_id, botId: r.bot_id, chatId: r.chat_id, senderId: r.sender_id,
  phone: { tenantId: r.tenant_id, userId: r.user_id, sessionId: r.phone_session_id },
  verifiedAt: r.verified_at, expiresAt: r.expires_at, revokedAt: r.revoked_at as null,
});

export function telegramGateStore(options: { botId: string; transaction: AuthorityTransaction }): TelegramAuthority {
  const botId = botIdSchema.parse(options.botId);
  return {
    transaction: options.transaction,
    // Locks the unconsumed event FOR UPDATE and its live link FOR SHARE through
    // commit and consumes the event once. A decision that is later rolled back
    // also gives the event back.
    async take(tx, updateId) {
      const tenantId = currentTenantId();
      if (!tenantId) return null;
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${LOCK_TIMEOUT_MS}ms`}, true)`;
      const rows = await tx.$queryRaw<EventRow[]>`
        SELECT u.update_id, u.chat_type, u.issued_at, u.approval_id, u.operation, l.id AS link_id, l.bot_id,
               l.chat_id, l.sender_id, l.tenant_id, l.user_id, l.phone_session_id, l.verified_at, l.expires_at, l.revoked_at
          FROM telegram_updates u
          JOIN telegram_links l ON l.tenant_id = u.tenant_id AND l.id = u.link_id AND l.bot_id = u.bot_id
         WHERE u.tenant_id = ${tenantId} AND u.bot_id = ${botId} AND u.update_id = ${updateId}
           AND u.operation IN ('STATUS','APPROVED','REJECTED') AND u.approval_id IS NOT NULL
           AND u.chat_type = 'private' AND u.consumed_at IS NULL AND l.revoked_at IS NULL
         FOR UPDATE OF u FOR SHARE OF l`;
      if (rows.length !== 1) return null;
      const r = rows[0];
      const consumed = await tx.telegramUpdate.updateMany({
        where: { tenantId, botId, updateId, consumedAt: null }, data: { consumedAt: await grantClockIn(tx) },
      });
      if (consumed.count !== 1) throw new Error("Telegram event changed under lock");
      return {
        event: {
          updateId: r.update_id, botId: r.bot_id, chatId: r.chat_id, senderId: r.sender_id, bindingId: r.link_id,
          chatType: r.chat_type as "private", issuedAt: r.issued_at, approvalId: r.approval_id,
          operation: r.operation as "STATUS" | "APPROVED" | "REJECTED",
        },
        owner: ownerOf(r),
      };
    },
    // Re-reads the same link and locks it through commit, whatever take did:
    // committed revokes are seen, later ones wait until the decision committed.
    async current(tx, bindingId) {
      const tenantId = currentTenantId();
      if (!tenantId || !linkId.safeParse(bindingId).success) return null;
      const [r] = await tx.$queryRaw<LinkRow[]>`
        SELECT id AS link_id, bot_id, chat_id, sender_id, tenant_id, user_id, phone_session_id,
               verified_at, expires_at, revoked_at
          FROM telegram_links
         WHERE tenant_id = ${tenantId} AND bot_id = ${botId} AND id = ${bindingId}::uuid AND revoked_at IS NULL
         FOR SHARE`;
      return r ? ownerOf(r) : null;
    },
  };
}
