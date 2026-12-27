import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { approvalsWait } from "../approval/wait-switch";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { confirmSchema, giveConsent, open, waitingJob, whoStarts } from "./confirm";
import { limitLockWaits } from "./job-store";
import { NotTried, startsNow, telegramRunKey } from "./jobs";
import { onlyOwner } from "./ownership";
import { linkStands } from "./phone-session";

// OTO-02 (APPROVALS_WAIT, default OFF): the question "start this job?" waits until the person says yes or no, as long
// as its chat is linked. It holds nothing meanwhile. The phone opens it, plans it with jobs/plan and shows both; the
// yes carries the value of each. Both are read again under the yes: when one differs, nothing is stored or started and
// the person is asked again. The consent is written in the transaction that starts the job, so a start that is refused
// or never ran spends neither the message nor the yes.
type Tx = Prisma.TransactionClient;
const oneSchema = z.strictObject({ updateId: scopeSchema.shape.userId });
const yesSchema = confirmSchema.extend({ shown: z.string().regex(/^[a-f0-9]{64}$/) });
export type WaitingYes = z.infer<typeof yesSchema>;

/** Opens one waiting question; decides nothing. `shown` is null when only a no is possible: for this person, or because no agent is left to do it. */
export async function openTelegramJob(botId: string, pairing: AuthorityTransaction, actor: Scope, body: unknown) {
  const parsed = oneSchema.safeParse(body);
  if (!approvalsWait() || !parsed.success || currentTenantId() !== actor.tenantId) return null;
  const { updateId } = parsed.data;
  const { tenantId, userId } = actor;
  return tenantTx(async tx => {
    const row = await tx.telegramUpdate.findFirst({
      where: { ...open(botId, actor, await grantClockIn(tx), true), ...waitingJob(actor), updateId },
      select: { companyId: true, message: true, issuedAt: true, consent: { select: { id: true } },
        link: { select: { expiresAt: true, phoneSessionId: true } } } });
    if (!row || !await linkStands(pairing, { tenantId, userId, sessionId: row.link.phoneSessionId })) return null;
    const who = await whoStarts(tx, tenantId, row.companyId);
    // A consent stored by the older way may name another plan, and it cannot be replaced.
    const mayStart = !row.consent && await onlyOwner(tx, tenantId, row.companyId, userId);
    return { updateId, companyId: row.companyId, message: row.message, issuedAt: row.issuedAt, confirmBefore: row.link.expiresAt,
      company: who?.company ?? null, agent: who?.agent ?? null, shown: mayStart && who?.agent ? who.shown : null };
  });
}

/** The yes to an opened question, or null when the body is none: then the caller goes the older way. */
export function waitingYes(body: unknown): WaitingYes | null {
  const parsed = approvalsWait() ? yesSchema.safeParse(body) : null;
  return parsed?.success ? parsed.data : null;
}

/** For telegramJobStore: writes the consent inside the transaction that starts the job. False: there is nothing to start. */
export const consentWithStart = (botId: string, pairing: AuthorityTransaction, actor: Scope, yes: WaitingYes) =>
  async (tx: Tx): Promise<boolean> =>
    currentTenantId() === actor.tenantId && await giveConsent(tx, botId, pairing, actor, yes, yes.shown) !== null;

/**
 * The answer to a yes that was not tried (NotTried): the question is open as before, unless a run may exist all the same. The
 * same yes can be starting its job at this moment, or an earlier one made the run and lost its own commit.
 */
export async function untried<T>(botId: string, actor: Scope, updateId: string, waits: boolean, create: () => Promise<T>): Promise<T | "open" | "unknown"> {
  try { return await create(); } catch (error) { if (!(error instanceof NotTried)) throw error; }
  const { tenantId } = actor;
  if (startsNow(tenantId, updateId)) return "unknown";
  return tenantTx(async tx => {
    // Another process that starts this job holds the row until it is through.
    const free = await tx.$queryRaw<unknown[]>`SELECT 1 FROM telegram_updates
      WHERE tenant_id = ${tenantId} AND bot_id = ${botId} AND update_id = ${updateId} AND consumed_at IS NULL FOR UPDATE SKIP LOCKED`;
    if (free.length !== 1) return "unknown";
    const stands = await tx.telegramUpdate.count({ where: { ...open(botId, actor, await grantClockIn(tx), waits), ...waitingJob(actor), updateId } });
    const made = await tx.run.findFirst({ where: { tenantId, idempotencyKey: telegramRunKey(botId, updateId) }, select: { id: true } });
    return stands === 1 && !made ? "open" : "unknown";
  });
}

/** Sent with /confirm by a phone that leaves the card of a question where it is when the answer is `open: true`. */
export const keepsQuestionHeader = "x-braavo-keeps-question";

/** Ends a question whose yes was not tried, for a phone that does not keep it. False: a run may exist, or it ended meanwhile. */
export async function endUntried(botId: string, actor: Scope, updateId: string): Promise<boolean> {
  const { tenantId, userId } = actor;
  return tenantTx(async tx => {
    await limitLockWaits(tx);
    const now = await grantClockIn(tx);
    const ended = await tx.telegramUpdate.updateMany({ where: { ...open(botId, actor, now), ...waitingJob(actor), updateId },
      data: { consumedAt: now } });
    if (ended.count !== 1) return false;
    const made = await tx.run.findFirst({ where: { tenantId, idempotencyKey: telegramRunKey(botId, updateId) }, select: { id: true } });
    await tx.telegramUpdate.updateMany({ where: { tenantId, botId, updateId, outcome: null }, data: { outcome: made ? "start_replayed" : "start_refused" } });
    await tx.telegramJobConsent.updateMany({ where: { tenantId, botId, updateId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
    if (made) return false;
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.job_not_started",
      resource: "telegram_update", resourceId: updateId, details: { phoneSessionId: actor.sessionId } } });
    return true;
  });
}

/**
 * The no: ends the question at any age, whoever owns the company now. "declined" also for a repeated one; "started" when
 * an earlier yes made the job and its answer was lost; null when there is nothing to decline.
 */
export async function declineTelegramJob(botId: string, actor: Scope, body: unknown): Promise<"declined" | "started" | null> {
  const parsed = oneSchema.safeParse(body);
  if (!approvalsWait() || !parsed.success || currentTenantId() !== actor.tenantId) return null;
  const { updateId } = parsed.data;
  const { tenantId, userId } = actor;
  return tenantTx(async tx => {
    await limitLockWaits(tx);
    const now = await grantClockIn(tx);
    // Waits for a start that is under way: a job that was started is not told as declined.
    const ended = await tx.telegramUpdate.updateMany({ where: { ...open(botId, actor, now, true), ...waitingJob(actor), updateId },
      data: { consumedAt: now } });
    if (ended.count !== 1) {
      return await tx.telegramUpdate.count({ where: { tenantId, botId, updateId, outcome: "declined", link: { userId } } }) ? "declined" : null;
    }
    const made = await tx.run.findFirst({ where: { tenantId, idempotencyKey: telegramRunKey(botId, updateId) }, select: { id: true } });
    await tx.telegramUpdate.updateMany({ where: { tenantId, botId, updateId, outcome: null }, data: { outcome: made ? "start_replayed" : "declined" } });
    if (made) return "started";
    await tx.telegramJobConsent.updateMany({ where: { tenantId, botId, updateId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
    await tx.activityLog.create({ data: { tenantId, actor: userId, action: "telegram.job_declined",
      resource: "telegram_update", resourceId: updateId, details: { phoneSessionId: actor.sessionId } } });
    return "declined";
  });
}
