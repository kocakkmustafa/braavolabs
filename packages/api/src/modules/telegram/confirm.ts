import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { limitLockWaits } from "./job-store";
import { CONFIRM_MS } from "./jobs";
import { holdOwner } from "./ownership";
import { linkStands, livePhoneSession } from "./phone-session";

// AJS-10 c, phone side. The actor is the authenticated phone session, never a
// Telegram identity. The phone lists the waiting messages of its account, plans
// one with jobs/plan, shows it, and confirms exactly that text and plan once. It
// need not be the session that made the link: that one has usually expired.
const confirmSchema = z.strictObject({
  updateId: scopeSchema.shape.userId, companyId: scopeSchema.shape.userId,
  messageDigest: z.string().regex(/^[a-f0-9]{64}$/), planHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
  confirmed: z.literal(true),
});

/** Newest first. An older one that is still in time can be confirmed once newer ones are gone. */
export const MAX_LISTED = 50;

const open = (botId: string, actor: Scope, now: Date) => ({
  tenantId: actor.tenantId, botId, chatType: "private", consumedAt: null,
  issuedAt: { gt: new Date(now.getTime() - CONFIRM_MS), lte: now },
  link: { userId: actor.userId, revokedAt: null, expiresAt: { gt: now } },
}) satisfies Prisma.TelegramUpdateWhereInput;

// Not confirmed yet, or confirmed by this same person but not started yet.
const waitingJob = (actor: Scope) => ({
  operation: "CREATE_JOB",
  OR: [{ consent: null }, { consent: { phoneUserId: actor.userId, consumedAt: null, revokedAt: null } }],
}) satisfies Prisma.TelegramUpdateWhereInput;

/** What waits for this person: messages that ask for a job, and approvals they asked to decide from the chat. */
export async function pendingTelegram(botId: string, pairing: AuthorityTransaction, actor: Scope) {
  if (currentTenantId() !== actor.tenantId) return { jobs: [], decisions: [] };
  const { tenantId, userId } = actor;
  const rows = await tenantTx(async tx => tx.telegramUpdate.findMany({
    where: { ...open(botId, actor, await grantClockIn(tx)),
      OR: [waitingJob(actor), { operation: { in: ["APPROVED", "REJECTED"] }, approvalId: { not: null } }] },
    orderBy: { receivedAt: "desc" }, take: MAX_LISTED,
    select: { updateId: true, companyId: true, message: true, issuedAt: true, operation: true, approvalId: true,
      link: { select: { phoneSessionId: true } } },
  }));
  const standing = new Set<string>();
  for (const sessionId of new Set(rows.map(r => r.link.phoneSessionId))) {
    if (await linkStands(pairing, { tenantId, userId, sessionId })) standing.add(sessionId);
  }
  const live = rows.filter(r => standing.has(r.link.phoneSessionId));
  const until = (issuedAt: Date) => ({ issuedAt, confirmBefore: new Date(issuedAt.getTime() + CONFIRM_MS) });
  return {
    jobs: live.filter(r => r.operation === "CREATE_JOB")
      .map(r => ({ updateId: r.updateId, companyId: r.companyId, message: r.message, ...until(r.issuedAt) })),
    decisions: live.filter(r => r.operation !== "CREATE_JOB")
      .map(r => ({ updateId: r.updateId, approvalId: r.approvalId, decision: r.operation, ...until(r.issuedAt) })),
  };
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
  const { tenantId, userId } = actor;
  return tenantTx(async tx => {
    await limitLockWaits(tx);
    // Holds the owner's membership and user row through commit; with it, the
    // phone session found live next cannot be revoked before the consent exists.
    if (!await holdOwner(tx, tenantId, companyId, userId) || !await livePhoneSession(pairing, actor)) return null;
    const now = await grantClockIn(tx);
    const row = await tx.telegramUpdate.findFirst({
      where: { ...open(botId, actor, now), ...waitingJob(actor), updateId, companyId },
      select: { message: true, taskId: true, issuedAt: true, linkId: true, link: { select: { expiresAt: true, phoneSessionId: true } } },
    });
    if (!row?.taskId || createHash("sha256").update(row.message).digest("hex") !== messageDigest) return null;
    // The consent names the session that made the link, as the database demands; the confirming one is in the log.
    const { phoneSessionId } = row.link;
    if (!await linkStands(pairing, { tenantId, userId, sessionId: phoneSessionId })) return null;
    // A link revoked after this read is refused again by take.
    const consent = await tx.telegramJobConsent.createMany({ skipDuplicates: true, data: [{
      tenantId, linkId: row.linkId, botId, updateId, companyId, taskId: row.taskId,
      phoneUserId: userId, phoneSessionId, messageDigest, planHash, confirmedAt: now,
      expiresAt: new Date(Math.min(row.issuedAt.getTime() + CONFIRM_MS, row.link.expiresAt.getTime())),
    }] });
    if (consent.count !== 1) {
      return await tx.telegramJobConsent.findFirst({ where: { tenantId, botId, updateId, companyId, linkId: row.linkId,
        phoneUserId: userId, phoneSessionId, messageDigest, planHash, consumedAt: null, revokedAt: null },
        select: { id: true } }) ? updateId : null;
    }
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.job_confirmed",
      resource: "telegram_update", resourceId: updateId, details: { companyId, phoneSessionId: actor.sessionId } } });
    return updateId;
  });
}
