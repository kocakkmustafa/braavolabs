/**
 * Self-service user endpoints — GDPR Article 17 + KVKK Madde 11(e/f).
 *
 *   GET    /api/v1/users/me     — current user profile (auth-gated)
 *   PATCH  /api/v1/users/me     — update own profile (name)
 *   DELETE /api/v1/users/me     — right to erasure
 *
 * Erasure semantics:
 *   - Removes the User row.
 *   - If this is the last user in the tenant, the tenant is also removed
 *     (cascades through Company → Agent → Pipeline → Run, ActivityLog,
 *     UsageMeter, AIConfig, AbTest — all `onDelete: Cascade` in schema).
 *   - If the tenant has other members, only the calling user is removed.
 *   - The web subscription of a tenant that is removed is ended at Stripe:
 *     at once, without a refund (billing/subscription-end.ts). Tried again
 *     until Stripe confirms it; the erasure never waits for that. The Stripe
 *     customer record and its invoices stay there. A tenant with other members
 *     keeps its subscription.
 *   - ActivityLog of the deletion is written FIRST so we keep an audit
 *     trail that the request happened, even after the row vanishes.
 *
 * The endpoint is intentionally synchronous — the user gets a 200 only
 * after the rows are gone. No "scheduled deletion" / "30-day undo" UX:
 * the spec says the right is immediate, and any delay needs an explicit
 * legal basis we don't have.
 */
import { Router, type Response } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { closedAccountMay } from "../../lib/account-closure";
import { revokeKnowledgeMember } from "../memory/knowledge-selection-hooks";
import { syncAppleSeats } from "../team-seats/apple-seats";
import { memberLeft } from "../team-seats/store";
import { transferSoleOwnerships } from "./owner-transfer";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { getTrialStatus } from "../../services/trial-llm";
import { env } from "../../config/env";
import { appleAccessRemovalRequired, revokeAppleAccess, type AppleRevocationOutcome } from "./apple-revocation";
import { rateLimit } from "../../middleware/rateLimit";
import { buildPersonalExport } from "./personal-export";
import { MAX_EXPORT_CURSOR_LENGTH } from "./personal-export-cursor";
import { appendErasureLedger, recordErasureTombstones } from "./erasure-tombstones";
import { eraseDetachedTenantData, eraseDetachedUserData } from "./detached-data";
import { accountMailDown } from "../../integrations/account-mail";
import { endSubscriptionNow, recordSubscriptionEnd, type OpenSubscriptionEnd, type SubscriptionCancellation } from "../billing/subscription-end";

export const userRouter = Router();
// A closed account keeps exactly these rights: download the own data, delete the account.
userRouter.use(closedAccountMay("GET /me/export", "POST /me/export/page", "DELETE /me"));

userRouter.use(authMiddleware);

// GET /api/v1/users/me — current user profile + trial LLM status.
// Trial block is what powers the "X free runs left — subscribe to keep
// going" banner in the dashboard. We compute it here (not on the client)
// because the counter lives on the tenant row and the client doesn't have
// direct DB access.
userRouter.get("/me", async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.auth!.userId },
      select: {
        id: true,
        email: true,
        emailVerifiedAt: true,
        aiConsentAt: true,
        name: true,
        avatarUrl: true,
        role: true,
        createdAt: true,
        appleId: true,
        tenant: {
          select: { id: true, name: true, slug: true, plan: true },
        },
      },
    });
    if (!user) throw new AppError(404, "User not found");

    const trial = await getTrialStatus(user.tenant.id);

    // Clients only need to know whether deletion should ask Apple for a fresh
    // authorization code (F04 token revocation); the Apple subject stays private.
    const { appleId, ...profile } = user;
    // Only for somebody who waits for the address check: can account mail not be sent at the moment?
    const mail = user.emailVerifiedAt ? {} : { mailDown: accountMailDown() };
    res.json({ ...profile, appleLinked: appleId !== null, trial, ...mail });
  } catch (err) { next(err); }
});

// PATCH /api/v1/users/me — update own profile. Only `name` is editable
// today (avatar upload doesn't exist yet; email changes would need a
// re-verification flow). Logged to activity_log like every mutation.
const updateMeSchema = z.object({
  name: z.string().trim().min(1).max(120),
});

userRouter.patch("/me", async (req, res, next) => {
  try {
    const body = updateMeSchema.parse(req.body);
    const user = await prisma.user.update({
      where: { id: req.auth!.userId },
      data: { name: body.name },
      select: { id: true, email: true, name: true, avatarUrl: true, role: true, createdAt: true },
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "user.update",
        resource: "user",
        resourceId: user.id,
      },
    });

    res.json(user);
  } catch (err) { next(err); }
});

// POST /api/v1/users/me/ai-consent — Apple 5.1.2(i) third-party AI data
// sharing consent. Explicit and revocable: granted=true stamps consent,
// granted=false clears it (run-triggering surfaces re-prompt). Always
// activity-logged so the consent trail is auditable.
const aiConsentSchema = z.object({ granted: z.boolean() });

userRouter.post("/me/ai-consent", async (req, res, next) => {
  try {
    const { granted } = aiConsentSchema.parse(req.body);
    const user = await prisma.user.update({
      where: { id: req.auth!.userId },
      data: { aiConsentAt: granted ? new Date() : null },
      select: { id: true, aiConsentAt: true },
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: granted ? "user.ai_consent_granted" : "user.ai_consent_revoked",
        resource: "user",
        resourceId: user.id,
      },
    });

    res.json({ aiConsentAt: user.aiConsentAt });
  } catch (err) { next(err); }
});

// The account's choice to send crash reports; no until they say yes, and a yes can be taken back at any time. The web app
// and the phone app read it before a report leaves the device, the server reads it before one of its own (lib/crash-consent.ts).
//   GET  /api/v1/users/me/crash-reports                      -> { granted }
//   POST /api/v1/users/me/crash-reports { granted: boolean } -> { granted }
const crashReportsSchema = z.object({ granted: z.boolean() });

userRouter.get("/me/crash-reports", async (req, res, next) => {
  try {
    const { userId, tenantId } = req.auth!;
    const consent = await prisma.crashReportConsent.findFirst({ where: { userId, tenantId }, select: { userId: true } });
    res.set("Cache-Control", "no-store").json({ granted: consent !== null });
  } catch (err) { next(err); }
});

userRouter.post("/me/crash-reports", async (req, res, next) => {
  try {
    const { granted } = crashReportsSchema.parse(req.body);
    const { userId, tenantId } = req.auth!;
    await tenantTx(async (tx) => {
      const { count } = granted
        ? await tx.crashReportConsent.createMany({ data: { userId, tenantId }, skipDuplicates: true })
        : await tx.crashReportConsent.deleteMany({ where: { userId, tenantId } });
      // The same answer once more is no new decision.
      if (count === 0) return;
      await tx.activityLog.create({
        data: { tenantId, actor: userId, resource: "user", resourceId: userId,
          action: granted ? "user.crash_reports_granted" : "user.crash_reports_revoked" },
      });
    });
    res.json({ granted });
  } catch (err) { next(err); }
});

// GET /api/v1/users/me/export — the caller's own personal data as a JSON download
// (GDPR Art. 15/20, KVKK Art. 11). Tight per-user hourly cap; see personal-export.ts
// for what is and is never included.
const exportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  maxRequests: 5,
  keyPrefix: "rl:user:export",
  identify: (req) => (req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined),
});

// Continue an authenticated export without using up the five starts per hour.
// The auth limiter family fails closed on a Redis outage, before cursor decryption.
const pageLimiter = rateLimit({
  windowMs: 60_000,
  maxRequests: 20,
  keyPrefix: "rl:auth:export-page",
  identify: (req) => (req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined),
});

async function sendExport(
  res: Response,
  { userId, tenantId }: { userId: string; tenantId: string },
  options?: { paged: true; cursor?: string; chats?: boolean },
) {
  const data = options
    ? await buildPersonalExport(userId, tenantId, options)
    : await buildPersonalExport(userId, tenantId);
  await prisma.activityLog.create({
    data: { tenantId, actor: userId, action: "user.data_export", resource: "user", resourceId: userId },
  });
  // Only the legacy response is itself a file. Paged clients strip nextCursor before saving.
  if (!options) {
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Disposition", `attachment; filename="braavolabs-data-export-${day}.json"`);
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(data);
}

userRouter.get("/me/export", exportLimiter, async (req, res, next) => {
  try {
    await sendExport(res, req.auth!, req.query?.paged === "1" ? { paged: true, chats: req.query?.chats === "1" } : undefined);
  } catch (err) { next(err); }
});

// Keep the opaque continuation out of query strings, browser history and access logs.
const exportPageBody = z.object({ cursor: z.string().min(1).max(MAX_EXPORT_CURSOR_LENGTH) }).strict();
userRouter.post("/me/export/page", pageLimiter, async (req, res, next) => {
  try {
    const parsed = exportPageBody.safeParse(req.body);
    if (!parsed.success) throw new AppError(400, "Invalid or expired export cursor");
    await sendExport(res, req.auth!, { paged: true, cursor: parsed.data.cursor });
  } catch (err) { next(err); }
});

// POST /api/v1/users/me/report-content — Apple 1.2 / Google Play AI-GC:
// in-app reporting of objectionable AI output. Stored in the activity
// log (auditable, reviewable by the operator); the acknowledgment is
// immediate, removal/handling is the operator runbook's job.
const reportSchema = z.object({
  target: z.string().trim().min(1).max(200),       // e.g. "run:<id>", "draft:<id>"
  reason: z.string().trim().min(1).max(120),        // category chosen in-app
  details: z.string().trim().max(2000).optional(),  // free text
});

userRouter.post("/me/report-content", async (req, res, next) => {
  try {
    const body = reportSchema.parse(req.body);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "content.report",
        resource: "moderation",
        resourceId: body.target.slice(0, 64),
        details: { target: body.target, reason: body.reason, details: body.details ?? null },
      },
    });

    res.status(201).json({ acknowledged: true });
  } catch (err) { next(err); }
});

// DELETE /api/v1/users/me — GDPR Article 17 right to erasure
//
// Confirmation pattern: the client must POST a body with `{confirm: "DELETE"}`
// to prevent fat-finger DELETE requests. This is a destructive irreversible
// action; a header-only flag is too easy to fire accidentally from a tool.
const deleteSchema = z.object({
  confirm: z.literal("DELETE", {
    error: "To confirm erasure, send body: { \"confirm\": \"DELETE\" }",
  }),
  // Fresh Sign in with Apple authorization code from the client, used once to
  // revoke the deleted account's Apple tokens. Never stored or logged.
  appleAuthorizationCode: z.string().min(1).max(4096).optional(),
});

const LAST_MEMBER_NOTE: Record<SubscriptionCancellation, string> = {
  NONE: "",
  ENDED: " The web subscription has ended.",
  PENDING: " The end of the web subscription is not confirmed yet; it is tried again automatically.",
};

userRouter.delete("/me", async (req, res, next) => {
  try {
    const { appleAuthorizationCode } = deleteSchema.parse(req.body);

    const userId = req.auth!.userId;
    const tenantId = req.auth!.tenantId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, appleId: true, tenant: { select: { plan: true } } },
    });
    if (!user) throw new AppError(404, "User not found");

    // YENI-31: the last-member decision and the delete share ONE transaction
    // with the tenant row locked, so two members of the same tenant deleting
    // concurrently serialize: the second one sees the first one's commit and
    // (if now alone) removes the tenant instead of leaving it half-erased.
    // No network call runs inside the transaction (Apple revocation and the end
    // of the web subscription are below).
    //
    // Lock choice: FOR UPDATE (not FOR NO KEY UPDATE) conflicts with the FK
    // KEY SHARE lock that inserting a child row (e.g. a new member joining)
    // takes on the tenant, so joins are held until this erasure commits. That
    // is deliberate: nobody can join a tenant that is being emptied. The cost
    // is a rare lock wait or deadlock victim, which surfaces as a retryable error.
    const { last: lastUser, tombstones, toEnd } = await tenantTx(async (tx: any) => {
      const lockedTenant = (await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`) as unknown[];
      // Double click / replay: the tenant or the user is already gone -> 404, not 500.
      const stillThere = lockedTenant && lockedTenant.length > 0
        ? ((await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} AND tenant_id = ${tenantId}`) as unknown[])
        : [];
      if (!stillThere || stillThere.length === 0) throw new AppError(404, "User not found");
      const siblingCount: number = await tx.user.count({
        where: { tenantId, NOT: { id: userId } },
      });
      const last = siblingCount === 0;
      // Read under the lock: a payment may have been recorded since the request began.
      const [billing] = (await tx.$queryRaw`SELECT stripe_customer_id, stripe_subscription_id FROM tenants WHERE id = ${tenantId}`) as
        Array<{ stripe_customer_id?: string | null; stripe_subscription_id?: string | null }>;
      const paid = { customerId: billing?.stripe_customer_id ?? null, subscriptionId: billing?.stripe_subscription_id ?? null };

      // Audit BEFORE delete — once the user row is gone, the foreign-key
      // reference would be the only proof and that's brittle. We use
      // `actor: "system"` after the fact so the entry survives the cascade.
      // YENI-20: identifiers only; the raw e-mail address is never recorded.
      await tx.activityLog.create({
        data: {
          tenantId,
          actor: "system",
          action: "user.delete_request",
          resource: "user",
          resourceId: userId,
          details: {
            role: user.role,
            plan: user.tenant.plan,
            lastUserInTenant: last,
            stripeSubscriptionId: paid.subscriptionId,
            tenantWillBeDeleted: last,
            appleLinked: Boolean(user.appleId),
            requestedAt: new Date().toISOString(),
          },
        },
      });

      // Tombstones (sha256 ids only) let a database restore re-apply this
      // erasure. The database row is written on this transaction's connection,
      // before the delete, so both commit or roll back together. The ledger
      // FILE is appended after the commit (below): a rolled-back deletion must
      // not leave a ledger entry that would erase the account on a restore.
      const written = await recordErasureTombstones(
        last ? [{ kind: "user", id: userId }, { kind: "tenant", id: tenantId }] : [{ kind: "user", id: userId }],
        { tx },
      );

      await eraseDetachedUserData(tx, userId);
      let toEnd: OpenSubscriptionEnd | null = null;
      if (last) {
        // Tenant cascade — Companies, Agents, Pipelines, Runs, RunSteps,
        // ToolCalls, Memory, ActivityLog, UsageMeter, AIConfig, AbTests all
        // go via `onDelete: Cascade`. The audit row written above is a tenant
        // row too, so on this path it is erased with the tenant; it survives
        // only when other members keep the tenant. Tables without a foreign key
        // to the tenant are not part of the cascade (detached-data.ts).
        // The order to end the web subscription commits with the deletion, so it is never lost. Other members keep theirs.
        toEnd = await recordSubscriptionEnd(tx, tenantId, paid);
        await eraseDetachedTenantData(tx, tenantId);
        await tx.tenant.delete({ where: { id: tenantId } });
      } else {
        // BRA-P2-07: silme ASLA bloke olmaz; tek-OWNER olunan şirketlerin sahipliği aynı tx'te devredilir
        // (owner-transfer.ts), ardından kullanıcı aynı tx'te silinir (yarış kapanır).
        await transferSoleOwnerships(tx, { tenantId, userId });
        await tx.user.delete({ where: { id: userId } });
        await memberLeft(tx, tenantId, userId);
      }
      return { last, tombstones: written, toEnd };
    });
    // BRA-532: after commit, every document selection of the erased user ends.
    revokeKnowledgeMember({ tenantId, userId });
    // After commit: append the erasure ledger. The erasure is already done and
    // must not be reported as failed, so a write error is logged for the operator.
    await appendErasureLedger(tombstones, env.ERASURE_LEDGER_PATH).catch((err: unknown) => {
      logger.error({ err, userId, tenantId }, "DSR: erasure ledger append failed after commit");
    });
    logger.info(
      { userId, tenantId },
      lastUser ? "DSR: user + last-tenant erased" : "DSR: user erased (tenant kept)",
    );

    // Asked for beside the Apple call; never throws, and answers after a few seconds at the latest.
    const ending = endSubscriptionNow(toEnd);

    // Erasure is complete; Apple revocation is best effort and never undoes it.
    // The outcome is reported explicitly instead of being assumed.
    const appleRevocation: AppleRevocationOutcome = await revokeAppleAccess({
      appleId: user.appleId,
      authorizationCode: appleAuthorizationCode,
      config: {
        clientId: env.APPLE_SIWA_BUNDLE_ID,
        teamId: env.APPLE_SIWA_TEAM_ID,
        keyId: env.APPLE_SIWA_KEY_ID,
        privateKey: env.APPLE_SIWA_PRIVATE_KEY,
      },
    }).catch((): AppleRevocationOutcome => "UNKNOWN");
    if (user.appleId) logger.info({ userId, appleRevocation }, "DSR: Sign in with Apple revocation outcome");
    // EK4-04: tells the App Store that the seat is free. Does nothing without Team seats and never fails the erasure.
    if (!lastUser) await syncAppleSeats(tenantId);

    const subscriptionCancellation = await ending;

    res.json({
      success: true,
      appleRevocation,
      appleAccessRemovalRequired: appleAccessRemovalRequired(appleRevocation),
      message: lastUser
        ? `Account and tenant erased.${LAST_MEMBER_NOTE[subscriptionCancellation]}`
        : "Account erased. Tenant retained because other members exist.",
      tenantDeleted: lastUser,
      // NONE: no web subscription was on record here, or other members keep it. PENDING: recorded, and tried again until it is confirmed.
      subscriptionCancellation,
      stripeRequiresManualCancellation: subscriptionCancellation === "PENDING",
    });
  } catch (err) { next(err); }
});
