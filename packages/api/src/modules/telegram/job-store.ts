import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { grantClockIn } from "../approval/grant-clock";
import type { TelegramJobAuthority } from "./jobs";
import { holdCompany } from "./ownership";

// AJS-10: production `take` adapter over telegram_updates, telegram_job_consents
// and telegram_links (schema batch #777). Only createTelegramJob calls it.
// webhook.ts writes the updates and confirm.ts the consents, all behind TELEGRAM_CHANNEL.
type Row = {
  tenant_id: string; bot_id: string; update_id: string; chat_type: string; issued_at: Date; message: string;
  operation: string; company_id: string; task_id: string; link_id: string; chat_id: string; sender_id: string;
  user_id: string; link_session_id: string; verified_at: Date; link_expires_at: Date; link_revoked_at: Date | null;
  consent_id: string; consent_link_id: string; consent_bot_id: string; consent_update_id: string;
  consent_company_id: string; consent_task_id: string; phone_user_id: string; phone_session_id: string;
  message_digest: string; plan_hash: string; confirmed_at: Date; consent_expires_at: Date; consent_revoked_at: Date | null;
};

export const botIdSchema = z.string().regex(/^[1-9][0-9]{0,15}$/).refine(v => Number.isSafeInteger(Number(v)));

/** Bound on each lock wait of one Telegram authority transaction; well below its own timeout. */
export const LOCK_TIMEOUT_MS = 5_000;

/** Applies LOCK_TIMEOUT_MS to every later lock wait of this transaction, and to nothing after it. */
export async function limitLockWaits(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${LOCK_TIMEOUT_MS}ms`}, true)`;
}

export function telegramJobStore(options: {
  botId: string;
  transaction: AuthorityTransaction;
  start: TelegramJobAuthority["start"];
  /** Writes the consent to a waiting question in the same transaction (waiting.ts). */
  consent?: (tx: Prisma.TransactionClient) => Promise<boolean>;
}):TelegramJobAuthority {
  const botId = botIdSchema.parse(options.botId);
  return {
    transaction: options.transaction,
    start: options.start,
    waits: options.consent !== undefined,
    // Holds the tenant and the company first (ownership.ts), then locks the unconsumed update and its unrevoked consent FOR UPDATE and the
    // live link FOR SHARE (a revoke or relink waits for commit), then stamps
    // consumed_at on both once, in the caller's transaction. Anything missing,
    // consumed, revoked or not a private CREATE_JOB returns null untouched. A
    // lock not granted in time aborts the transaction, so nothing is consumed;
    // the limit also covers the ownership locks taken after this.
    async take(tx: Prisma.TransactionClient, tenantId: string, updateId: string) {
      await limitLockWaits(tx);
      if (options.consent && !await options.consent(tx)) return null;
      const seen = await tx.telegramUpdate.findFirst({ where: { tenantId, botId, updateId, consumedAt: null }, select: { companyId: true } });
      if (!seen || !await holdCompany(tx, tenantId, seen.companyId)) return null;
      const rows = await tx.$queryRaw<Row[]>`
        SELECT u.tenant_id, u.bot_id, u.update_id, u.chat_type, u.issued_at, u.message, u.operation,
               u.company_id, u.task_id, u.link_id, l.chat_id, l.sender_id, l.user_id,
               l.phone_session_id AS link_session_id, l.verified_at, l.expires_at AS link_expires_at,
               l.revoked_at AS link_revoked_at, c.id AS consent_id, c.link_id AS consent_link_id,
               c.bot_id AS consent_bot_id, c.update_id AS consent_update_id, c.company_id AS consent_company_id,
               c.task_id AS consent_task_id, c.phone_user_id, c.phone_session_id, c.message_digest, c.plan_hash,
               c.confirmed_at, c.expires_at AS consent_expires_at, c.revoked_at AS consent_revoked_at
          FROM telegram_updates u
          JOIN telegram_job_consents c
            ON c.tenant_id = u.tenant_id AND c.bot_id = u.bot_id AND c.update_id = u.update_id
          JOIN telegram_links l
            ON l.tenant_id = u.tenant_id AND l.id = u.link_id AND l.bot_id = u.bot_id
         WHERE u.tenant_id = ${tenantId} AND u.bot_id = ${botId} AND u.update_id = ${updateId}
           AND u.operation = 'CREATE_JOB' AND u.chat_type = 'private'
           AND u.consumed_at IS NULL AND c.consumed_at IS NULL
           AND c.revoked_at IS NULL AND l.revoked_at IS NULL
         FOR UPDATE OF u, c FOR SHARE OF l`;
      if (rows.length !== 1) return null;
      const r = rows[0];
      // Database time, after the locks, as the single consumption instant.
      const consumedAt = await grantClockIn(tx);
      const update = await tx.telegramUpdate.updateMany({
        where: { tenantId, botId, updateId, consumedAt: null },
        data: { consumedAt },
      });
      const consent = await tx.telegramJobConsent.updateMany({
        where: { tenantId, id: r.consent_id, consumedAt: null, revokedAt: null },
        data: { consumedAt },
      });
      if (update.count !== 1 || consent.count !== 1) throw new Error("Telegram job authority changed under lock");

      const account = { botId: r.bot_id, senderId: r.sender_id, chatId: r.chat_id, bindingId: r.link_id };
      return {
        event: {
          ...account, updateId: r.update_id, companyId: r.company_id, taskId: r.task_id, operation: r.operation,
          chatType: r.chat_type, verified: true, issuedAt: r.issued_at, message: r.message,
        },
        owner: {
          ...account, phone: { tenantId: r.tenant_id, userId: r.user_id, sessionId: r.link_session_id },
          verifiedAt: r.verified_at, expiresAt: r.link_expires_at, revokedAt: r.link_revoked_at,
        },
        consent: {
          botId: r.consent_bot_id, senderId: r.sender_id, chatId: r.chat_id, bindingId: r.consent_link_id,
          updateId: r.consent_update_id, companyId: r.consent_company_id, taskId: r.consent_task_id,
          operation: "CREATE_JOB",
          phone: { tenantId: r.tenant_id, userId: r.phone_user_id, sessionId: r.phone_session_id },
          messageDigest: r.message_digest, confirmed: true, confirmedAt: r.confirmed_at,
          expiresAt: r.consent_expires_at, revokedAt: r.consent_revoked_at, planHash: r.plan_hash,
        },
      };
    },
    async settle(tx, tenantId, updateId, outcome) {
      const settled = await tx.telegramUpdate.updateMany({
        where: { tenantId, botId, updateId, consumedAt: { not: null }, outcome: null }, data: { outcome },
      });
      if (settled.count !== 1) throw new Error("Telegram outcome not recorded");
    },
  };
}
