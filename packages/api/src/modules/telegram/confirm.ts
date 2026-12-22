import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentOwner } from "../../lib/run-loop-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { limitLockWaits } from "./job-store";
import { livePhoneSession } from "./phone-session";
import { FRESH_MS, MAX_RECENT } from "./webhook";

// AJS-10 c, phone side. The actor is the authenticated phone session, never a
// Telegram identity. The phone lists its own waiting messages, plans one with
// jobs/plan, shows it, and confirms exactly that text and plan once.
const confirmSchema = z.strictObject({
  updateId: scopeSchema.shape.userId, companyId: scopeSchema.shape.userId,
  messageDigest: z.string().regex(/^[a-f0-9]{64}$/), planHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
  confirmed: z.literal(true),
});

const waiting = (botId: string, actor: Scope, now: Date): Prisma.TelegramUpdateWhereInput => ({
  tenantId: actor.tenantId, botId, operation: "CREATE_JOB", chatType: "private", consumedAt: null,
  // Not confirmed yet, or confirmed by this same phone session but not started yet.
  OR: [{ consent: null }, { consent: { phoneUserId: actor.userId, phoneSessionId: actor.sessionId, consumedAt: null, revokedAt: null } }],
  issuedAt: { gt: new Date(now.getTime() - FRESH_MS), lte: now },
  link: { userId: actor.userId, phoneSessionId: actor.sessionId, revokedAt: null, expiresAt: { gt: now } },
});

export async function pendingTelegramJobs(botId: string, actor: Scope) {
  if (currentTenantId() !== actor.tenantId) return [];
  return tenantTx(async tx => {
    const rows = await tx.telegramUpdate.findMany({
      where: waiting(botId, actor, await grantClockIn(tx)), orderBy: { receivedAt: "desc" }, take: MAX_RECENT,
      select: { updateId: true, companyId: true, message: true, issuedAt: true },
    });
    return rows.map(r => ({ ...r, confirmBefore: new Date(r.issuedAt.getTime() + FRESH_MS) }));
  });
}

/**
 * Writes the single consent of one waiting message; the update id, or null for
 * every refusal. Repeating the same confirmation before the consent is consumed
 * returns the same consent, so a start refused as busy can be tried again.
 */
export async function confirmTelegramJob(
  botId: string, pairing: AuthorityTransaction, actor: Scope, body: unknown,
): Promise<string | null> {
  const parsed = confirmSchema.safeParse(body);
  if (!parsed.success || currentTenantId() !== actor.tenantId) return null;
  const { updateId, companyId, messageDigest, planHash } = parsed.data;
  const { tenantId, userId, sessionId } = actor;
  return tenantTx(async tx => {
    await limitLockWaits(tx);
    // Holds the owner's membership and user row through commit; with it, the
    // phone session found live next cannot be revoked before the consent exists.
    if (await currentOwner(tx, tenantId, companyId) !== userId || !await livePhoneSession(pairing, actor)) return null;
    const now = await grantClockIn(tx);
    const row = await tx.telegramUpdate.findFirst({
      where: { ...waiting(botId, actor, now), updateId, companyId },
      select: { message: true, taskId: true, issuedAt: true, linkId: true, link: { select: { expiresAt: true } } },
    });
    if (!row?.taskId || createHash("sha256").update(row.message).digest("hex") !== messageDigest) return null;
    // A link revoked after this read is refused again by take.
    const consent = await tx.telegramJobConsent.createMany({ skipDuplicates: true, data: [{
      tenantId, linkId: row.linkId, botId, updateId, companyId, taskId: row.taskId,
      phoneUserId: userId, phoneSessionId: sessionId, messageDigest, planHash, confirmedAt: now,
      expiresAt: new Date(Math.min(row.issuedAt.getTime() + FRESH_MS, row.link.expiresAt.getTime())),
    }] });
    if (consent.count !== 1) {
      return await tx.telegramJobConsent.findFirst({ where: { tenantId, botId, updateId, companyId, linkId: row.linkId,
        phoneUserId: userId, phoneSessionId: sessionId, messageDigest, planHash, consumedAt: null, revokedAt: null },
        select: { id: true } }) ? updateId : null;
    }
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.job_confirmed",
      resource: "telegram_update", resourceId: updateId, details: { companyId } } });
    return updateId;
  });
}
