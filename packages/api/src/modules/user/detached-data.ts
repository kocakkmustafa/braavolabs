/**
 * Rows an account deletion must remove itself.
 *
 * Deleting a tenant or a user cascades through foreign keys. The tables below hold a tenant or user id WITHOUT such a
 * key, so the cascade does not reach them. Call these helpers in the deletion's own transaction, before the tenant or
 * user row goes, so that everything commits or rolls back together. `account-deletion.db.test.ts` compares this list
 * with the foreign keys of the real database: a new table outside the cascade fails there until it is handled here.
 *
 * Every condition names the erased tenant or user: rows of other tenants are never deleted, also not through a cascade.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

/** Replaces the id of an erased reporter: the safety report stays, the link to the person does not. */
export const ERASED_USER = "erased-user";

export async function eraseDetachedTenantData(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
  if (!tenantId) throw new Error("Tenant id is required"); // an undefined filter value would match every row
  // Sources go with their session.
  await tx.webResearchSession.deleteMany({ where: { tenantId } });

  // Templates and connectors nobody else can get. Approved public and unlisted ones were published on purpose and stay
  // in the catalog. `installCount` is the only number about other tenants that the restricted role can read (row-level
  // security hides their installs), so it decides whether a delete could cascade into another tenant's rows.
  const withheld = { publisherTenantId: tenantId, OR: [{ visibility: "PRIVATE" as const }, { visibility: "PUBLIC" as const, isApproved: false }] };
  const templates = await tx.companyTemplate.findMany({
    where: withheld, select: { id: true, installCount: true, installs: { where: { tenantId }, select: { id: true }, take: 1 } },
  });
  for (const t of templates) {
    // A tenant counts once, however often it installs. Compared again in the write, so a new install is never cut off.
    const { count } = await tx.companyTemplate.deleteMany({
      where: { id: t.id, ...withheld, installCount: { lte: t.installs.length } },
    });
    if (count === 0) {
      // Installed elsewhere while it was public: the others keep their install record, which shows the
      // name, and the company snapshot goes.
      await tx.companyTemplate.updateMany({
        where: { id: t.id, ...withheld },
        data: { visibility: "PRIVATE", isApproved: false, snapshot: {}, primitives: [], description: "", vendor: "", iconUrl: null, screenshotUrls: [] },
      });
    }
  }
  const connectors = await tx.connector.findMany({ where: withheld, select: { id: true, slug: true } });
  for (const c of connectors) {
    // This count rises with every install, also a repeated one, and never falls. The tenant's own activity log has one
    // line for each of them, so a higher count means that another tenant installed it: that install must keep running.
    const own = await tx.activityLog.count({
      where: { tenantId, action: "marketplace.install", details: { path: ["slug"], equals: c.slug } },
    });
    const { count } = await tx.connector.deleteMany({ where: { id: c.id, ...withheld, installCount: { lte: own } } });
    if (count === 0) {
      // Only what the other installs need stays: the address, the way to sign in, the signed tool list.
      await tx.connector.updateMany({
        where: { id: c.id, ...withheld },
        data: { visibility: "PRIVATE", description: "", vendor: "", iconUrl: null, documentationUrl: null },
      });
    }
  }

  // Connector installs hold the encrypted credentials; their spend, bindings and preferences go with them.
  await tx.tenantConnector.deleteMany({ where: { tenantId } });
  await tx.templateRating.deleteMany({ where: { tenantId } });
  await tx.templateInstall.deleteMany({ where: { tenantId } });
  await tx.referral.deleteMany({ where: { referrerTenantId: tenantId } });
  // The referrer keeps its own converted row; it no longer says who joined.
  await tx.referral.updateMany({ where: { referredTenantId: tenantId }, data: { referredTenantId: null } });
}

export async function eraseDetachedUserData(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  if (!userId) throw new Error("User id is required");
  await tx.skillReport.updateMany({ where: { reporterUserId: userId }, data: { reporterUserId: ERASED_USER } });
  await tx.skillVersion.updateMany({ where: { reviewedBy: userId }, data: { reviewedBy: ERASED_USER } });
  await tx.skillPublisher.deleteMany({ where: { userId, packages: { none: {} } } });
  // Published skills stay available under their handle; nobody can publish under it any more.
  await tx.skillPublisher.updateMany({ where: { userId }, data: { userId: `${ERASED_USER}:${randomUUID()}` } });
}
