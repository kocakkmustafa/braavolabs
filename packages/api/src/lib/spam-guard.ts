/**
 * Spam guard (CLAUDE.md rule 6): >=3 unanswered outreach stops the contact.
 *
 * One threshold, one comparison, two counters for the two entry points:
 *  - sequence runner: unanswered SENDS to an address (activity_log
 *    `outreach.email_sent`, and every mail that may have gone out, minus
 *    `outreach.reply_received`);
 *  - enroll endpoint: ACTIVE, unreplied ENROLLMENTS of a contact.
 * Both previously inlined their own `>= 3`; results are unchanged.
 */
import { prisma } from "./db";
import { enrolledFor, normalizeEmail } from "./email-suppression";

export const SPAM_GUARD_LIMIT = 3;

/** The reason in `outreach.paused` when a mail was refused or perhaps accepted: nobody knows, so it counts as sent. */
export const DELIVERY_UNCERTAIN = "delivery_uncertain";

export function isSpamLimitReached(unanswered: number): boolean {
  return unanswered >= SPAM_GUARD_LIMIT;
}

/** The runner and the reply route write the normalised address, so another spelling of it is the same recipient. */
export async function countUnansweredSends(tenantId: string, email: string): Promise<number> {
  const address = normalizeEmail(email);
  const sent = await prisma.activityLog.count({
    where: {
      tenantId,
      action: "outreach.email_sent",
      details: { path: ["recipientEmail"], equals: address },
    },
  });
  const uncertain = await prisma.activityLog.findMany({
    where: {
      tenantId, action: "outreach.paused", resource: "outreach_enrollment",
      resourceId: { in: await enrolledFor(tenantId, address) }, details: { path: ["reason"], equals: DELIVERY_UNCERTAIN },
    },
    select: { resourceId: true, details: true },
  });
  // Two jobs may have written the same pause: one mail counts once.
  const perhaps = new Set(uncertain.map((r) => `${r.resourceId}:${String((r.details as { step?: unknown } | null)?.step)}`)).size;
  const replies = await prisma.activityLog.count({
    where: {
      tenantId,
      action: "outreach.reply_received",
      details: { path: ["contactEmail"], equals: address },
    },
  });
  return Math.max(0, sent + perhaps - replies);
}

export async function countActiveUnansweredEnrollments(tenantId: string, contactId: string): Promise<number> {
  return prisma.outreachEnrollment.count({
    where: {
      contactId,
      status: "ACTIVE",
      repliedAt: null,
      sequence: { company: { tenantId } },
    },
  });
}
