/**
 * Outbound-email suppression list (opt-out must be honoured).
 *
 * One row per (tenant, normalised address). Every query carries `tenantId`
 * (CLAUDE.md rule 10). Phone numbers are deliberately NOT covered here: a
 * phone DNC model is a founder decision (see voice.service.ts placeOutboundCall).
 */
import { prisma } from "./db";

export const SUPPRESSION_REASONS = ["UNSUBSCRIBE", "BOUNCE", "COMPLAINT", "MANUAL"] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function isEmailSuppressed(tenantId: string, email: string): Promise<boolean> {
  const row = await prisma.emailSuppression.findFirst({
    where: { tenantId, email: normalizeEmail(email) },
    select: { id: true },
  });
  return row !== null;
}

/** Written by outreach/enroll.ts for every enrollment, with the address it was made for (normalised) and the contact. */
export const ENROLL_ACTION = "outreach.enroll";

/** The enrollments that were made for this address, also when the contact has another one by now. */
export async function enrolledFor(tenantId: string, email: string): Promise<string[]> {
  const rows = await prisma.activityLog.findMany({
    where: { tenantId, action: ENROLL_ACTION, resource: "outreach_enrollment", details: { path: ["contactEmail"], equals: normalizeEmail(email) } },
    select: { resourceId: true },
  });
  return rows.flatMap((r) => r.resourceId ?? []);
}

/** The enrollments of this address: those of a contact that has it now, and those that were made for it. */
const ofAddress = async (tenantId: string, email: string) => ({
  contact: { company: { tenantId } },
  OR: [
    { contact: { email: { equals: normalizeEmail(email), mode: "insensitive" as const } } },
    { id: { in: await enrolledFor(tenantId, email) } },
  ],
});

/**
 * Did this address opt out anywhere in the tenant? The suppression list, or any enrollment of this address that was
 * unsubscribed (older rows of the member's unsubscribe route have no list entry).
 */
export async function hasOptedOut(tenantId: string, email: string): Promise<boolean> {
  const normalized = normalizeEmail(email);
  const unsubscribed = await prisma.outreachEnrollment.findFirst({
    where: {
      AND: [
        { OR: [{ status: "UNSUBSCRIBED" }, { unsubscribedAt: { not: null } }] }, // a reply once overwrote the status
        await ofAddress(tenantId, normalized),
      ],
    },
    select: { id: true },
  });
  return unsubscribed !== null || (await isEmailSuppressed(tenantId, normalized));
}

/** Ends every live enrollment of this address in the tenant. */
export async function stopEnrollments(tenantId: string, email: string): Promise<number> {
  const { count } = await prisma.outreachEnrollment.updateMany({
    where: {
      status: { in: ["ACTIVE", "PAUSED"] },
      ...(await ofAddress(tenantId, email)),
    },
    data: { status: "UNSUBSCRIBED", unsubscribedAt: new Date() },
  });
  return count;
}

/**
 * A contact opted out: the address it has now and every one it was enrolled with go on the list, and all its
 * enrollments end, with those of other contacts that have one of these addresses.
 */
export async function optOutContact(tenantId: string, contact: { id: string; email: string | null }): Promise<void> {
  const enrolled = await prisma.activityLog.findMany({
    where: { tenantId, action: ENROLL_ACTION, resource: "outreach_enrollment", details: { path: ["contactId"], equals: contact.id } },
    select: { details: true },
  });
  const before = enrolled.map((r) => (r.details as { contactEmail?: unknown } | null)?.contactEmail);
  const addresses = new Set([contact.email, ...before].flatMap((e) => (typeof e === "string" && e.trim() ? [normalizeEmail(e)] : [])));
  for (const address of addresses) {
    await suppressEmail(tenantId, address, "UNSUBSCRIBE");
    await stopEnrollments(tenantId, address);
  }
  await prisma.outreachEnrollment.updateMany({
    where: { contactId: contact.id, contact: { company: { tenantId } }, status: { in: ["ACTIVE", "PAUSED"] } },
    data: { status: "UNSUBSCRIBED", unsubscribedAt: new Date() },
  });
}

/** Idempotent: an existing row keeps its original reason. */
export async function suppressEmail(
  tenantId: string,
  email: string,
  reason: SuppressionReason,
): Promise<void> {
  const normalized = normalizeEmail(email);
  await prisma.emailSuppression.upsert({
    where: { tenantId_email: { tenantId, email: normalized } },
    create: { tenantId, email: normalized, reason },
    update: {},
  });
}
