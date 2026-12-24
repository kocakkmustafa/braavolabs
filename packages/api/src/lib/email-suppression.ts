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

/**
 * Did this address opt out anywhere in the tenant? The suppression list, or any enrollment of any contact row with
 * this address that was unsubscribed (older rows of the member's unsubscribe route have no list entry).
 */
export async function hasOptedOut(tenantId: string, email: string): Promise<boolean> {
  const normalized = normalizeEmail(email);
  const unsubscribed = await prisma.outreachEnrollment.findFirst({
    where: {
      OR: [{ status: "UNSUBSCRIBED" }, { unsubscribedAt: { not: null } }], // a reply once overwrote the status
      contact: {
        email: { equals: normalized, mode: "insensitive" },
        company: { tenantId },
      },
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
      contact: { email: { equals: normalizeEmail(email), mode: "insensitive" }, company: { tenantId } },
    },
    data: { status: "UNSUBSCRIBED", unsubscribedAt: new Date() },
  });
  return count;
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
