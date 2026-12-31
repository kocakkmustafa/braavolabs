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
export async function optOutContact(tenantId: string, contact: { id: string; email: string | null }): Promise<number> {
  const enrolled = await prisma.activityLog.findMany({
    where: { tenantId, action: ENROLL_ACTION, resource: "outreach_enrollment", details: { path: ["contactId"], equals: contact.id } },
    select: { details: true },
  });
  const before = enrolled.map((r) => (r.details as { contactEmail?: unknown } | null)?.contactEmail);
  const addresses = new Set([contact.email, ...before].flatMap((e) => (typeof e === "string" && e.trim() ? [normalizeEmail(e)] : [])));
  let ended = 0;
  for (const address of addresses) {
    await suppressEmail(tenantId, address, "UNSUBSCRIBE");
    ended += await stopEnrollments(tenantId, address);
  }
  const { count } = await prisma.outreachEnrollment.updateMany({
    where: { contactId: contact.id, contact: { company: { tenantId } }, status: { in: ["ACTIVE", "PAUSED"] } },
    data: { status: "UNSUBSCRIBED", unsubscribedAt: new Date() },
  });
  // On what has ended the state stays, the time says it: so the opt-out also goes with the contact to an address it gets later.
  await prisma.outreachEnrollment.updateMany({
    where: { contactId: contact.id, contact: { company: { tenantId } }, unsubscribedAt: null },
    data: { unsubscribedAt: new Date() },
  });
  return ended + count;
}

/**
 * Whoever reads the mails of this address opted out: the address, and as in optOutContact every contact that has it now or was
 * enrolled with it, also when that enrollment ended long ago. Returns how many enrollments ended with it.
 */
export async function optOutAddress(tenantId: string, email: string): Promise<number> {
  const address = normalizeEmail(email);
  await suppressEmail(tenantId, address, "UNSUBSCRIBE");
  let ended = await stopEnrollments(tenantId, address);
  const enrolled = await prisma.activityLog.findMany({
    where: { tenantId, action: ENROLL_ACTION, resource: "outreach_enrollment", details: { path: ["contactEmail"], equals: address } },
    select: { details: true },
  });
  const ids = enrolled.flatMap((r) => {
    const id = (r.details as { contactId?: unknown } | null)?.contactId;
    return typeof id === "string" ? [id] : [];
  });
  const contacts = await prisma.contact.findMany({
    where: { company: { tenantId }, OR: [{ email: { equals: address, mode: "insensitive" } }, { id: { in: ids } }] },
    select: { id: true, email: true },
  });
  // A contact that was deleted meanwhile: its other addresses still stand in the record.
  const gone = [...new Set(ids)].filter((id) => !contacts.some((c) => c.id === id)).map((id) => ({ id, email: null }));
  for (const contact of [...contacts, ...gone]) ended += await optOutContact(tenantId, contact);
  return ended;
}

/** Idempotent, also when two ask at the same moment: an existing row keeps its original reason. */
export async function suppressEmail(
  tenantId: string,
  email: string,
  reason: SuppressionReason,
): Promise<void> {
  const normalized = normalizeEmail(email);
  // One statement (ON CONFLICT DO NOTHING). An upsert reads first, so the second of two at once ran into the unique key.
  await prisma.emailSuppression.createMany({ data: [{ tenantId, email: normalized, reason }], skipDuplicates: true });
}
