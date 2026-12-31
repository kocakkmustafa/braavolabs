/**
 * Personal data export (GDPR Art. 15/20, KVKK Art. 11) — the requester's OWN data only.
 *
 * Every query is keyed by the requester's user id and, for tenant-owned tables, by the requester's tenant id.
 * Selects are explicit allow-lists and the output is built field by field, so a secret column can never ride along.
 * NEVER exported: password hash, reset/verify token hashes, push tokens and their hashes, provider API keys,
 * TOTP secrets, recovery codes, OAuth tokens, webhook secrets, store receipts/transaction ids, payment-provider ids,
 * request IPs, free-form run/log payloads, and provider account subject ids (only the provider NAME is listed).
 *
 * With FULL_DATA_EXPORT, and only for a client that asks (`chats`), two lists more: what the person wrote in the chat of a run,
 * with the answers in the runs that only this person talks in, and the instructions the person gave to a run. Never a message
 * of somebody else, nor an answer to one. Texts pass lib/export-mask.ts. A chat of the desktop app or of the command line is
 * stored on that computer and never reaches this file.
 */
import { exportWindow } from "./personal-export-cursor";
import { prisma } from "../../lib/db";
import { memberCompany } from "../../lib/company-scope";
import { maskText } from "../../lib/export-mask";
import { sessionStampEnabled } from "../approval/decision-session";
import { AppError } from "../../middleware/error";

/** Upper bound per list so one export stays a bounded read. */
const LIST_CAP = 1000;

export async function buildPersonalExport(userId: string, tenantId: string, options?: { paged: true; cursor?: string; chats?: boolean }) {
  const { includes, chats, after, bounded, limits } = exportWindow(userId, tenantId, LIST_CAP, options);
  const [withChats, withInstructions] = [chats("chatMessages"), chats("runInstructions")];
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true, tenantId: true, email: true, emailVerifiedAt: true, aiConsentAt: true, name: true, avatarUrl: true,
      role: true, createdAt: true, updatedAt: true,
      // Presence only: used to name the provider, the values are never output.
      googleId: true, githubId: true, appleId: true, oidcSubject: true,
      // GUV-01: that it is on and since when. Read also while the switch is off: the stored row is the person's data.
      secondStep: { select: { confirmedAt: true } },
      crashReportConsent: { select: { grantedAt: true } },
      tenant: { select: { id: true, name: true, plan: true, trialRunsUsed: true, trialRunsLimit: true, createdAt: true } },
    },
  });
  // The token's tenant must be the user's own; anything else is treated as not found.
  if (!user || user.tenantId !== tenantId) throw new AppError(404, "User not found");

  const [memberships, approvals, runs, devices, prefs, publisher, activity, storeSubs, chatMessages, instructions] = await Promise.all([
    includes("companyMemberships") ? prisma.companyMember.findMany({
      where: { ...after("companyMemberships"), userId, tenantId, company: { tenantId } },
      select: { id: true, tenantId: true, companyId: true, role: true, createdAt: true, company: { select: { name: true } }, tenant: { select: { name: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: LIST_CAP + 1,
    }) : [],
    includes("approvalDecisions") ? prisma.approval.findMany({
      where: { ...after("approvalDecisions"), decidedBy: userId, run: { tenantId } },
      select: { id: true, runId: true, type: true, status: true, amountUsd: true, decidedAt: true, createdAt: true, decidedFrom: true, decidedChannel: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }) : [],
    includes("ownedRuns") ? prisma.run.findMany({
      where: { ...after("ownedRuns"), ownerUserId: userId, tenantId },
      select: { id: true, status: true, trigger: true, createdAt: true, completedAt: true, deliveryApprovedAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }) : [],
    includes("devices") ? prisma.device.findMany({
      where: { ...after("devices"), userId },
      select: { id: true, platform: true, deviceName: true, osVersion: true, locale: true, lastSeenAt: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }) : [],
    prisma.notificationPref.findUnique({
      where: { userId },
      select: { approvals: true, risks: true, runs: true, drafts: true, approvalReminders: true, timeZone: true },
    }),
    prisma.skillPublisher.findUnique({
      where: { userId },
      select: { handle: true, verified: true, official: true, status: true, strikes: true, createdAt: true },
    }),
    includes("activity") ? prisma.activityLog.findMany({
      where: { ...after("activity"), actor: userId, tenantId },
      select: { id: true, action: true, resource: true, resourceId: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }) : [],
    includes("subscription.storeSubscriptions") ? prisma.mobileSubscription.findMany({
      where: { ...after("subscription.storeSubscriptions"), tenantId },
      select: { id: true, createdAt: true, provider: true, productId: true, status: true, planTier: true, startedAt: true, expiresAt: true, autoRenew: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }) : [],
    withChats ? prisma.jobMessage.findMany({
      where: { AND: [after("chatMessages"), { tenantId, OR: [
        { role: "USER", authorUserId: userId },
        // An answer belongs to the person only where nobody else wrote; a message whose author is gone counts as somebody else.
        { role: "ASSISTANT", run: { ownerUserId: userId, pipeline: { company: memberCompany({ tenantId, userId }) },
          chatMessages: { none: { role: "USER", OR: [{ authorUserId: null }, { authorUserId: { not: userId } }] } } } },
      ] }] },
      select: { id: true, runId: true, role: true, content: true, editedContent: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }) : [],
    withInstructions ? prisma.steeringMessage.findMany({
      where: { ...after("runInstructions"), createdBy: userId, run: { pipeline: { company: memberCompany({ tenantId, userId }) } } },
      select: { id: true, runId: true, kind: true, content: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: LIST_CAP + 1,
    }) : [],
  ]);

  const providers = [
    user.googleId ? "google" : null,
    user.githubId ? "github" : null,
    user.appleId ? "apple" : null,
    user.oidcSubject ? "oidc" : null,
  ].filter((p): p is string => p !== null);

  return {
    exportedAt: new Date().toISOString(),
    profile: {
      id: user.id, email: user.email, emailVerifiedAt: user.emailVerifiedAt, name: user.name, avatarUrl: user.avatarUrl,
      aiConsentAt: user.aiConsentAt, createdAt: user.createdAt, updatedAt: user.updatedAt, signInProviders: providers,
      ...(user.crashReportConsent ? { crashReportsAt: user.crashReportConsent.grantedAt } : {}),
      ...(user.secondStep?.confirmedAt ? { secondStep: { on: true, since: user.secondStep.confirmedAt } } : {}),
    },
    tenant: { id: user.tenant.id, name: user.tenant.name, role: user.role, createdAt: user.tenant.createdAt },
    companyMemberships: bounded("companyMemberships", memberships).map((m) => ({
      tenantId: m.tenantId, tenantName: m.tenant.name, companyId: m.companyId, companyName: m.company.name, role: m.role, createdAt: m.createdAt,
    })),
    approvalDecisions: bounded("approvalDecisions", approvals).map((a) => ({
      id: a.id, runId: a.runId, type: a.type, status: a.status, amountUsd: a.amountUsd, decidedAt: a.decidedAt, createdAt: a.createdAt,
      // ONY-13: only when it is known; "signed" says whether the device proved it.
      ...(sessionStampEnabled() && (a.decidedChannel ?? a.decidedFrom) ? { decidedOn: a.decidedChannel ?? a.decidedFrom, signed: !!a.decidedChannel } : {}),
    })),
    ownedRuns: bounded("ownedRuns", runs).map((r) => ({
      id: r.id, status: r.status, trigger: r.trigger, createdAt: r.createdAt, completedAt: r.completedAt, deliveryApprovedAt: r.deliveryApprovedAt,
    })),
    devices: bounded("devices", devices).map((d) => ({
      id: d.id, platform: d.platform, deviceName: d.deviceName, osVersion: d.osVersion, locale: d.locale, lastSeenAt: d.lastSeenAt, createdAt: d.createdAt,
    })),
    notificationPreferences: prefs
      ? { approvals: prefs.approvals, risks: prefs.risks, runs: prefs.runs, drafts: prefs.drafts,
        // OTO-02: only written while approvals wait; shown when the person has something stored there.
        ...(prefs.timeZone || prefs.approvalReminders === false ? { approvalReminders: prefs.approvalReminders, timeZone: prefs.timeZone } : {}) }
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
    ...(withChats ? { chatMessages: bounded("chatMessages", chatMessages).map((m) => ({
      runId: m.runId, role: m.role, content: maskText(m.editedContent ?? m.content), createdAt: m.createdAt,
    })) } : {}),
    ...(withInstructions ? { runInstructions: bounded("runInstructions", instructions).map((m) => ({
      runId: m.runId, kind: m.kind, content: maskText(m.content), createdAt: m.createdAt,
    })) } : {}),
    exportLimits: limits(),
  };
}
