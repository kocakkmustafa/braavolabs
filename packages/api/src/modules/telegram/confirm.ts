import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { canonicalize } from "../approval/exact-action";
import { grantClockIn } from "../approval/grant-clock";
import { approvalsWait } from "../approval/wait-switch";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { limitLockWaits } from "./job-store";
import { CONFIRM_MS, StartRefused } from "./jobs";
import { holdAgents, holdOwner } from "./ownership";
import { linkStands, livePhoneSession } from "./phone-session";

// AJS-10 c, phone side. The actor is the authenticated phone session, never a
// Telegram identity. The phone lists the waiting messages of its account, plans
// one with jobs/plan, shows it, and confirms exactly that text and plan once. It
// need not be the session that made the link: that one has usually expired.
export const confirmSchema = z.strictObject({
  updateId: scopeSchema.shape.userId, companyId: scopeSchema.shape.userId,
  messageDigest: z.string().regex(/^[a-f0-9]{64}$/), planHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
  confirmed: z.literal(true),
});

/** Newest first. An older one that is still in time can be confirmed once newer ones are gone. */
export const MAX_LISTED = 50;

/** `waits`: a job question of any age (waiting.ts); else only one of the last ten minutes. */
export const open = (botId: string, actor: Scope, now: Date, waits = false) => ({
  tenantId: actor.tenantId, botId, chatType: "private", consumedAt: null,
  issuedAt: { ...(waits ? {} : { gt: new Date(now.getTime() - CONFIRM_MS) }), lte: now },
  link: { userId: actor.userId, revokedAt: null, expiresAt: { gt: now } },
}) satisfies Prisma.TelegramUpdateWhereInput;

// Not confirmed yet, or confirmed by this same person but not started yet.
export const waitingJob = (actor: Scope) => ({
  operation: "CREATE_JOB",
  OR: [{ consent: null }, { consent: { phoneUserId: actor.userId, consumedAt: null, revokedAt: null } }],
}) satisfies Prisma.TelegramUpdateWhereInput;

/** Who would do the job now: the company and its first agent, as startJob picks it, and one value for all that shapes the work. */
export async function whoStarts(tx: Prisma.TransactionClient, tenantId: string, companyId: string) {
  const company = await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { name: true } });
  if (!company) return null;
  const agent = await tx.agent.findFirst({ where: { companyId, company: { tenantId } }, orderBy: { createdAt: "asc" },
    select: { id: true, name: true, role: true, systemPrompt: true, tools: true, model: true, maxTokens: true, autonomy: true,
      modelMode: true, modelModeConfig: true, reasoningEffort: true } });
  const plain: unknown = JSON.parse(JSON.stringify(["telegram-job.v1", tenantId, companyId, company, agent]));
  return { company: company.name, agent: agent?.name ?? null, shown: createHash("sha256").update(canonicalize(plain)).digest("hex") };
}

/**
 * What waits for this person: messages that ask for a job, and approvals they asked to decide from the chat.
 * `body.waits` comes from a phone that opens a question before its yes. With APPROVALS_WAIT it also gets the job
 * questions older than ten minutes; every other phone gets the list as before. A decision keeps its ten minutes in
 * both: it is an answer that needs a signature of a few minutes, and the approval itself waits in its own list.
 */
export async function pendingTelegram(botId: string, pairing: AuthorityTransaction, actor: Scope, body?: unknown) {
  if (currentTenantId() !== actor.tenantId) return { jobs: [], decisions: [] };
  const { tenantId, userId } = actor;
  const waits = approvalsWait() && z.object({ waits: z.literal(true) }).safeParse(body).success;
  const found = await tenantTx(async tx => {
    const now = await grantClockIn(tx);
    const { issuedAt } = open(botId, actor, now);
    return tx.telegramUpdate.findMany({
      where: { ...open(botId, actor, now, waits),
        OR: [waitingJob(actor), { operation: { in: ["APPROVED", "REJECTED"] }, approvalId: { not: null }, issuedAt }] },
      orderBy: { receivedAt: "desc" }, take: MAX_LISTED + 1,
      select: { updateId: true, companyId: true, message: true, issuedAt: true, operation: true, approvalId: true,
        link: { select: { phoneSessionId: true, expiresAt: true } } },
    });
  });
  const rows = found.slice(0, MAX_LISTED);
  const standing = new Set<string>();
  for (const sessionId of new Set(rows.map(r => r.link.phoneSessionId))) {
    if (await linkStands(pairing, { tenantId, userId, sessionId })) standing.add(sessionId);
  }
  const live = rows.filter(r => standing.has(r.link.phoneSessionId));
  const until = (issuedAt: Date) => ({ issuedAt, confirmBefore: new Date(issuedAt.getTime() + CONFIRM_MS) });
  return {
    // `more`: older ones follow once these are answered.
    ...(waits ? { waits: true, more: found.length > MAX_LISTED } : {}),
    jobs: live.filter(r => r.operation === "CREATE_JOB").map(r => ({ updateId: r.updateId, companyId: r.companyId, message: r.message,
      // A waiting question has no clock of its own: it goes with the link of its chat.
      ...(waits ? { issuedAt: r.issuedAt, confirmBefore: r.link.expiresAt } : until(r.issuedAt)) })),
    decisions: live.filter(r => r.operation !== "CREATE_JOB")
      .map(r => ({ updateId: r.updateId, approvalId: r.approvalId, decision: r.operation, ...until(r.issuedAt) })),
  };
}

/**
 * Writes the single consent of one waiting message; the update id, or null for
 * every refusal. Repeating the same confirmation before the consent is consumed
 * returns the same consent, so a start refused as busy can be tried again.
 * `place` (jobs.ts): throws NotTried, and nothing is stored, when this process cannot start a job now: the next yes may be to a new plan.
 */
export async function confirmTelegramJob(
  botId: string, pairing: AuthorityTransaction, actor: Scope, body: unknown, place?: { take(): void },
): Promise<string | null> {
  const parsed = confirmSchema.safeParse(body);
  if (!parsed.success || currentTenantId() !== actor.tenantId) return null;
  return tenantTx(async tx => {
    await limitLockWaits(tx);
    const given = await giveConsent(tx, botId, pairing, actor, parsed.data);
    if (given) place?.take();
    return given;
  });
}

/**
 * The consent, in the caller's transaction, which has bounded its lock waits. `shown` (waiting.ts): the person opened
 * a question of any age; throws StartRefused when somebody or something else would do the job now.
 */
export async function giveConsent(
  tx: Prisma.TransactionClient, botId: string, pairing: AuthorityTransaction, actor: Scope,
  { updateId, companyId, messageDigest, planHash }: Omit<z.infer<typeof confirmSchema>, "confirmed">, shown?: string,
): Promise<string | null> {
  const { tenantId, userId } = actor;
  const waits = shown !== undefined;
  // Holds the owner's membership and user row through commit; with it, the
  // phone session found live next cannot be revoked before the consent exists.
  if (!await holdOwner(tx, tenantId, companyId, userId) || !await livePhoneSession(pairing, actor)) return null;
  const now = await grantClockIn(tx);
  const row = await tx.telegramUpdate.findFirst({
    where: { ...open(botId, actor, now, waits), ...waitingJob(actor), updateId, companyId },
    select: { message: true, taskId: true, issuedAt: true, linkId: true, link: { select: { expiresAt: true, phoneSessionId: true } } },
  });
  if (!row?.taskId || createHash("sha256").update(row.message).digest("hex") !== messageDigest) return null;
  // The consent names the session that made the link, as the database demands; the confirming one is in the log.
  const { phoneSessionId } = row.link;
  if (!await linkStands(pairing, { tenantId, userId, sessionId: phoneSessionId })) return null;
  // Held until the start is through, so the job is made for the agent that was shown.
  if (waits) await holdAgents(tx, tenantId, companyId);
  if (waits && (await whoStarts(tx, tenantId, companyId))?.shown !== shown) throw new StartRefused();
  // A link revoked after this read is refused again by take.
  const consent = await tx.telegramJobConsent.createMany({ skipDuplicates: true, data: [{
    tenantId, linkId: row.linkId, botId, updateId, companyId, taskId: row.taskId,
    phoneUserId: userId, phoneSessionId, messageDigest, planHash, confirmedAt: now,
    expiresAt: new Date(Math.min((waits ? now : row.issuedAt).getTime() + CONFIRM_MS, row.link.expiresAt.getTime())),
  }] });
  if (consent.count !== 1) {
    return await tx.telegramJobConsent.findFirst({ where: { tenantId, botId, updateId, companyId, linkId: row.linkId,
      phoneUserId: userId, phoneSessionId, messageDigest, planHash, consumedAt: null, revokedAt: null },
      select: { id: true } }) ? updateId : null;
  }
  await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.job_confirmed",
    resource: "telegram_update", resourceId: updateId, details: { companyId, phoneSessionId: actor.sessionId } } });
  return updateId;
}
