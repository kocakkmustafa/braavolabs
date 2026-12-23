import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import type { TelegramAuthority } from "./gate";
import { botIdSchema, limitLockWaits } from "./job-store";

// ENT-05: durable `take` and `current` for telegramGate over telegram_updates
// and telegram_links. Only telegramGate calls it. The
// whole decision runs as aicos_pairing, which gets its grants on these two
// tables from packages/db/scripts/telegram-gate-grants.sql (telegram.md).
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
    // No locks: tells the gate what to lock first. Nothing read here is trusted until take read it again.
    async peek(tx, updateId) {
      const tenantId = currentTenantId();
      if (!tenantId) return null;
      await limitLockWaits(tx);
      const seen = await tx.telegramUpdate.findFirst({
        where: { tenantId, botId, updateId, consumedAt: null, approvalId: { not: null } },
        select: { approvalId: true, operation: true, link: { select: { userId: true } } },
      });
      if (!seen?.approvalId) return null;
      const grant = await tx.pairedApproval.findFirst({
        where: { tenantId, approvalId: seen.approvalId, recipientUserId: seen.link.userId }, select: { phoneSessionId: true } });
      return { approvalId: seen.approvalId, operation: seen.operation, userId: seen.link.userId, sessionId: grant?.phoneSessionId ?? null };
    },
    // Locks the unconsumed event FOR UPDATE and its live link FOR SHARE through
    // commit and consumes the event once. A decision that is later rolled back
    // also gives the event back.
    async take(tx, updateId, userId) {
      const tenantId = currentTenantId();
      if (!tenantId) return null;
      await limitLockWaits(tx);
      // Already held when the approval was found. Without one it is taken here: deleting the account locks the user first.
      const user = await tx.$queryRaw<unknown[]>`SELECT 1 FROM users WHERE id = ${userId} AND tenant_id = ${tenantId} FOR SHARE`;
      if (user.length !== 1) return null;
      const rows = await tx.$queryRaw<EventRow[]>`
        SELECT u.update_id, u.chat_type, u.issued_at, u.approval_id, u.operation, l.id AS link_id, l.bot_id,
               l.chat_id, l.sender_id, l.tenant_id, l.user_id, l.phone_session_id, l.verified_at, l.expires_at, l.revoked_at
          FROM telegram_updates u
          JOIN telegram_links l ON l.tenant_id = u.tenant_id AND l.id = u.link_id AND l.bot_id = u.bot_id
         WHERE u.tenant_id = ${tenantId} AND u.bot_id = ${botId} AND u.update_id = ${updateId}
           AND u.operation IN ('STATUS','APPROVED','REJECTED') AND u.approval_id IS NOT NULL
           AND u.chat_type = 'private' AND u.consumed_at IS NULL AND l.revoked_at IS NULL AND l.user_id = ${userId}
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
      // The user row is held by the grant lock, so a sign-out that ends the link is seen here or waits.
      return r && await tx.pairingSession.findFirst({
        where: { id: r.phone_session_id, tenantId, userId: r.user_id, side: "phone", revokedAt: null }, select: { id: true },
      }) ? ownerOf(r) : null;
    },
    async settle(tx, updateId, outcome) {
      const tenantId = currentTenantId();
      if (!tenantId) throw new Error("Telegram outcome not recorded");
      const settled = await tx.telegramUpdate.updateMany({
        where: { tenantId, botId, updateId, consumedAt: { not: null }, outcome: null }, data: { outcome } });
      if (settled.count !== 1) throw new Error("Telegram outcome not recorded");
    },
  };
}
