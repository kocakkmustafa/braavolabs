/**
 * Personal data export (GDPR Art. 15/20, KVKK Art. 11) — the requester's OWN data only.
 *
 * Every query is keyed by the requester's user id and, for tenant-owned tables, by the requester's tenant id.
 * Selects are explicit allow-lists and the output is built field by field, so a secret column can never ride along.
 * NEVER exported: password hash, reset/verify token hashes, push tokens and their hashes, provider API keys,
 * TOTP secrets, recovery codes, OAuth tokens, webhook secrets, store receipts/transaction ids, payment-provider ids,
 * request IPs, free-form run/log payloads, and provider account subject ids (only the provider NAME is listed).
 */
import { prisma } from "../../lib/db";
import { AppError } from "../../middleware/error";

/** Upper bound per list so one export stays a bounded read. */
const LIST_CAP = 1000;

export async function buildPersonalExport(userId: string, tenantId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true, tenantId: true, email: true, emailVerifiedAt: true, aiConsentAt: true, name: true, avatarUrl: true,
      role: true, createdAt: true, updatedAt: true,
      // Presence only: used to name the provider, the values are never output.
      googleId: true, githubId: true, appleId: true, oidcSubject: true,
      tenant: { select: { id: true, name: true, plan: true, trialRunsUsed: true, trialRunsLimit: true, createdAt: true } },
    },
  });
  // The token's tenant must be the user's own; anything else is treated as not found.
  if (!user || user.tenantId !== tenantId) throw new AppError(404, "User not found");

  const [memberships, approvals, runs, devices, prefs, publisher, activity, storeSubs] = await Promise.all([
    prisma.companyMember.findMany({
      where: { userId, tenantId },
      select: { id: true, tenantId: true, companyId: true, role: true, createdAt: true, company: { select: { name: true } }, tenant: { select: { name: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: LIST_CAP + 1,
    }),
    prisma.approval.findMany({
      where: { decidedBy: userId, run: { tenantId } },
      select: { id: true, runId: true, type: true, status: true, amountUsd: true, decidedAt: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }),
    prisma.run.findMany({
      where: { ownerUserId: userId, tenantId },
      select: { id: true, status: true, trigger: true, createdAt: true, completedAt: true, deliveryApprovedAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }),
    prisma.device.findMany({
      where: { userId },
      select: { id: true, platform: true, deviceName: true, osVersion: true, locale: true, lastSeenAt: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }),
    prisma.notificationPref.findUnique({
      where: { userId },
      select: { approvals: true, risks: true, runs: true, drafts: true },
    }),
    prisma.skillPublisher.findUnique({
      where: { userId },
      select: { handle: true, verified: true, official: true, status: true, strikes: true, createdAt: true },
    }),
    prisma.activityLog.findMany({
      where: { actor: userId, tenantId },
      select: { action: true, resource: true, resourceId: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }),
    prisma.mobileSubscription.findMany({
      where: { tenantId },
      select: { provider: true, productId: true, status: true, planTier: true, startedAt: true, expiresAt: true, autoRenew: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }),
  ]);

  const providers = [
    user.googleId ? "google" : null,
    user.githubId ? "github" : null,
    user.appleId ? "apple" : null,
    user.oidcSubject ? "oidc" : null,
  ].filter((p): p is string => p !== null);

  // The extra row only establishes overflow. Report JSON paths, never row contents or identifiers.
  const truncatedLists: string[] = [];
  function bounded<T>(path: string, rows: T[]): T[] {
    if (rows.length <= LIST_CAP) return rows;
    truncatedLists.push(path);
    return rows.slice(0, LIST_CAP);
  }

  return {
    exportedAt: new Date().toISOString(),
    profile: {
      id: user.id, email: user.email, emailVerifiedAt: user.emailVerifiedAt, name: user.name, avatarUrl: user.avatarUrl,
      aiConsentAt: user.aiConsentAt, createdAt: user.createdAt, updatedAt: user.updatedAt, signInProviders: providers,
    },
    tenant: { id: user.tenant.id, name: user.tenant.name, role: user.role, createdAt: user.tenant.createdAt },
    companyMemberships: bounded("companyMemberships", memberships).map((m) => ({
      tenantId: m.tenantId, tenantName: m.tenant.name, companyId: m.companyId, companyName: m.company.name, role: m.role, createdAt: m.createdAt,
    })),
    approvalDecisions: bounded("approvalDecisions", approvals).map((a) => ({
      id: a.id, runId: a.runId, type: a.type, status: a.status, amountUsd: a.amountUsd, decidedAt: a.decidedAt, createdAt: a.createdAt,
    })),
    ownedRuns: bounded("ownedRuns", runs).map((r) => ({
      id: r.id, status: r.status, trigger: r.trigger, createdAt: r.createdAt, completedAt: r.completedAt, deliveryApprovedAt: r.deliveryApprovedAt,
    })),
    devices: bounded("devices", devices).map((d) => ({
      id: d.id, platform: d.platform, deviceName: d.deviceName, osVersion: d.osVersion, locale: d.locale, lastSeenAt: d.lastSeenAt, createdAt: d.createdAt,
    })),
    notificationPreferences: prefs
      ? { approvals: prefs.approvals, risks: prefs.risks, runs: prefs.runs, drafts: prefs.drafts }
      : null,
    skillPublisher: publisher
      ? { handle: publisher.handle, verified: publisher.verified, official: publisher.official, status: publisher.status, strikes: publisher.strikes, createdAt: publisher.createdAt }
      : null,
    activity: bounded("activity", activity).map((l) => ({ action: l.action, resource: l.resource, resourceId: l.resourceId, createdAt: l.createdAt })),
    subscription: {
      plan: user.tenant.plan,
      trialRunsUsed: user.tenant.trialRunsUsed,
      trialRunsLimit: user.tenant.trialRunsLimit,
      storeSubscriptions: bounded("subscription.storeSubscriptions", storeSubs).map((s) => ({
        provider: s.provider, productId: s.productId, status: s.status, planTier: s.planTier, startedAt: s.startedAt, expiresAt: s.expiresAt, autoRenew: s.autoRenew,
      })),
    },
    exportLimits: { perList: LIST_CAP, truncatedLists },
  };
}
