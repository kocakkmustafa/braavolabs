/** Rows in every table that holds a tenant or user id without a foreign key (modules/user/detached-data.ts). */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Seed } from "./db-harness";

/**
 * Tables the deletion of a tenant does not reach through REQUIRED cascading foreign keys, and why each may stay out of
 * the clean-up or how it is cleaned. A new table that appears here must be handled before it is listed.
 */
export const OUTSIDE_CASCADE: Record<string, string> = {
  _prisma_migrations: "no tenant data",
  bench_runs: "platform benchmark", bench_suites: "platform benchmark",
  company_templates: "cleaned", connectors: "cleaned", referrals: "cleaned",
  skill_publishers: "cleaned", skill_reports: "cleaned",
  template_installs: "cleaned", template_ratings: "cleaned",
  tenant_connectors: "cleaned", tenant_connector_spend: "with its install",
  web_research_sessions: "cleaned", web_research_sources: "with its session",
  erasure_tombstones: "hashes only, needed after a restore",
  google_purchase_aliases: "cascades when owned; the key is empty only for unowned hashes",
  iap_webhook_deliveries: "delivery fingerprints, no tenant id", push_token_fences: "token hashes",
  stripe_webhook_events: "payment provider events, no tenant column",
  subscription_ends: "open cancellations of deleted accounts, provider ids only, removed when confirmed",
  skill_packages: "public registry", skill_revocations: "public registry", skill_versions: "public registry",
};

export async function tablesOutsideCascade(db: PrismaClient): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ name: string }>>`
    WITH RECURSIVE fk AS (
      SELECT c.conrelid AS child, c.confrelid AS parent FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confdeltype = 'c' AND (SELECT bool_and(a.attnotnull) FROM pg_attribute a
        WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey))
    ), reached AS (
      SELECT 'public.tenants'::regclass::oid AS t UNION SELECT fk.child FROM fk JOIN reached r ON fk.parent = r.t
    )
    SELECT c.relname::text AS name FROM pg_class c
    WHERE c.relkind IN ('r', 'p') AND c.relnamespace = 'public'::regnamespace AND c.oid NOT IN (SELECT t FROM reached)`;
  return rows.map(r => r.name);
}

/** `userId` belongs to `own`; `other` is a second tenant that must keep everything of its own. */
export async function seedDetached(db: PrismaClient, own: Seed, userId: string, other: Seed) {
  const id = () => randomUUID();
  const research = async (s: Seed) => (await db.webResearchSession.create({
    data: { tenantId: s.tenantId, companyId: s.companyId, query: "synthetic question",
      sources: { create: { url: "https://example.invalid/a", content: "synthetic text", contentHash: id() } } },
    include: { sources: true },
  }));
  const template = (publisherTenantId: string, data: object = {}) => db.companyTemplate.create({
    data: { slug: id(), name: "T", vendor: "V", description: "synthetic", snapshot: { agents: ["synthetic"] }, publisherTenantId, isApproved: true, ...data },
  });
  const connector = (publisherTenantId: string, data: object = {}) => db.connector.create({
    data: { slug: id(), name: "C", vendor: "V", description: "synthetic", mcpServerUrl: "https://example.invalid/mcp", publisherTenantId, isApproved: true, ...data },
  });
  const install = (tenantId: string, connectorId: string) =>
    db.tenantConnector.create({ data: { tenantId, connectorId, encryptedCredentials: "synthetic" } });

  const ownResearch = await research(own), otherResearch = await research(other);
  const privateTemplate = await template(own.tenantId, { installCount: 1 });
  const pendingTemplate = await template(own.tenantId, { visibility: "PUBLIC", isApproved: false });
  const publicTemplate = await template(own.tenantId, { visibility: "PUBLIC", installCount: 2 });
  const withdrawnTemplate = await template(own.tenantId, { installCount: 2 });
  const otherTemplate = await template(other.tenantId);
  for (const [templateId, tenantId] of [[privateTemplate.id, own.tenantId], [publicTemplate.id, own.tenantId], [publicTemplate.id, other.tenantId],
    [withdrawnTemplate.id, own.tenantId], [withdrawnTemplate.id, other.tenantId]] as const) {
    await db.templateInstall.create({ data: { templateId, tenantId } });
  }
  for (const tenantId of [own.tenantId, other.tenantId]) {
    await db.templateRating.create({ data: { templateId: publicTemplate.id, tenantId, rating: 4, review: "synthetic" } });
  }
  // Installed, saved again, removed and installed once more: three counted installs, one row.
  const privateConnector = await connector(own.tenantId, { installCount: 3 });
  for (let i = 0; i < 3; i++) {
    await db.activityLog.create({ data: { tenantId: own.tenantId, actor: userId, action: "marketplace.install", resource: "tenant_connector", details: { slug: privateConnector.slug } } });
  }
  const publicConnector = await connector(own.tenantId, { visibility: "PUBLIC", installCount: 2 });
  const withdrawnConnector = await connector(own.tenantId, { installCount: 1 });
  const otherConnector = await connector(other.tenantId);
  await install(own.tenantId, privateConnector.id);
  await install(own.tenantId, publicConnector.id);
  const otherInstalls = [await install(other.tenantId, publicConnector.id), await install(other.tenantId, withdrawnConnector.id)];
  const referred = await db.referral.create({ data: { referrerTenantId: other.tenantId, referralCode: id(), referredTenantId: own.tenantId, status: "CONVERTED" } });
  await db.referral.create({ data: { referrerTenantId: own.tenantId, referralCode: id(), referredTenantId: other.tenantId, status: "CONVERTED" } });

  // One publisher without packages for the erased user; a second person with a published skill, and a report by each.
  const stranger = id();
  await db.skillPublisher.create({ data: { userId, handle: id() } });
  const registry = await db.skillPublisher.create({ data: { userId: stranger, handle: id() } });
  const pkg = await db.skillPackage.create({ data: { name: id(), publisherId: registry.id, description: "synthetic" } });
  const version = await db.skillVersion.create({ data: { packageId: pkg.id, version: "1.0.0", sourceRepo: "a/b", sourceRef: "c", bundle: "x", sha256: id(), size: 1, skillMd: "x", files: [], findings: [], reviewedBy: userId } });
  const report = await db.skillReport.create({ data: { versionId: version.id, reporterUserId: userId, reason: "synthetic" } });
  const strangerReport = await db.skillReport.create({ data: { versionId: version.id, reporterUserId: stranger, reason: "synthetic" } });

  const templateIds = [privateTemplate, pendingTemplate, publicTemplate, withdrawnTemplate, otherTemplate].map(t => t.id);
  const connectorIds = [privateConnector, publicConnector, withdrawnConnector, otherConnector].map(c => c.id);
  const sorted = (ids: string[]) => [...ids].sort();
  const idsOf = (rows: Array<{ id: string }>) => sorted(rows.map(r => r.id));

  return {
    /** What is left, in a form a test can compare in one step. */
    async left() {
      const tenantId = own.tenantId;
      const withdrawn = await db.companyTemplate.findUnique({ where: { id: withdrawnTemplate.id } });
      return {
        research: await db.webResearchSession.count({ where: { tenantId } }),
        sources: await db.webResearchSource.count({ where: { id: ownResearch.sources[0]!.id } }),
        installs: await db.tenantConnector.count({ where: { tenantId } }),
        spend: await db.tenantConnectorSpend.count({ where: { tenantId } }),
        templateInstalls: await db.templateInstall.count({ where: { tenantId } }),
        ratings: await db.templateRating.count({ where: { tenantId } }),
        referrer: await db.referral.count({ where: { referrerTenantId: tenantId } }),
        referred: await db.referral.count({ where: { referredTenantId: tenantId } }),
        publisher: await db.skillPublisher.count({ where: { userId } }),
        reports: await db.skillReport.count({ where: { reporterUserId: userId } }),
        reviews: await db.skillVersion.count({ where: { reviewedBy: userId } }),
        withdrawnConnector: await db.connector.findUnique({ where: { id: withdrawnConnector.id }, select: { description: true, vendor: true, mcpServerUrl: true } }),
        withdrawn: { snapshot: withdrawn?.snapshot, description: withdrawn?.description, vendor: withdrawn?.vendor, visibility: withdrawn?.visibility },
        templates: idsOf(await db.companyTemplate.findMany({ where: { id: { in: templateIds } }, select: { id: true } })),
        connectors: idsOf(await db.connector.findMany({ where: { id: { in: connectorIds } }, select: { id: true } })),
      };
    },
    erased: {
      research: 0, sources: 0, installs: 0, spend: 0, templateInstalls: 0, ratings: 0, referrer: 0, referred: 0, publisher: 0, reports: 0, reviews: 0,
      withdrawnConnector: { description: "", vendor: "", mcpServerUrl: "https://example.invalid/mcp" },
      withdrawn: { snapshot: {}, description: "", vendor: "", visibility: "PRIVATE" },
      templates: sorted([publicTemplate.id, withdrawnTemplate.id, otherTemplate.id]),
      connectors: sorted([publicConnector.id, withdrawnConnector.id, otherConnector.id]),
    },
    /** Everything the second tenant and the stranger own; must be the same before and after. */
    async neighbours() {
      const tenantId = other.tenantId;
      return {
        research: await db.webResearchSession.findMany({ where: { tenantId }, include: { sources: true } }),
        otherResearch: otherResearch.id,
        installs: await db.tenantConnector.findMany({ where: { tenantId }, orderBy: { id: "asc" }, include: { spend: true } }),
        templateInstalls: await db.templateInstall.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
        ratings: await db.templateRating.findMany({ where: { tenantId } }),
        referral: await db.referral.findUnique({ where: { id: referred.id }, select: { referrerTenantId: true, referralCode: true, status: true } }),
        publicTemplate: await db.companyTemplate.findUnique({ where: { id: publicTemplate.id } }),
        connectors: await db.connector.findMany({ where: { id: { in: [publicConnector.id, otherConnector.id] } }, orderBy: { id: "asc" } }),
        registry: await db.skillPublisher.findUnique({ where: { id: registry.id }, include: { packages: true } }),
        report: await db.skillReport.findUnique({ where: { id: report.id }, select: { reason: true, status: true, versionId: true } }),
        strangerReport: await db.skillReport.findUnique({ where: { id: strangerReport.id } }),
      };
    },
    otherInstalls: otherInstalls.length,
    async drop() {
      await db.companyTemplate.deleteMany({ where: { id: { in: templateIds } } });
      await db.connector.deleteMany({ where: { id: { in: connectorIds } } });
      await db.webResearchSession.deleteMany({ where: { tenantId: { in: [own.tenantId, other.tenantId] } } });
      await db.referral.deleteMany({ where: { referrerTenantId: { in: [own.tenantId, other.tenantId] } } });
      await db.skillPackage.deleteMany({ where: { id: pkg.id } });
      await db.skillPublisher.deleteMany({ where: { OR: [{ id: registry.id }, { userId }] } });
    },
  };
}
