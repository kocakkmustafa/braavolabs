import { memberCompany } from "../../lib/company-scope";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { LIST_TAKE, capRows } from "../../lib/list-cap";
import { AppError } from "../../middleware/error";
import { z } from "zod";
import { notifyTenantUsers } from "../../services/push";
import { getEffectivePlan } from "../billing/entitlement-ledger.service";
import { assertOutboundFeatureEnabled } from "../../lib/outbound-gates";
import { hasOptedOut } from "../../lib/email-suppression";
import { appendLegalFooter } from "../../lib/outbound-footer";
import { contactMailProblem } from "../../integrations/email-providers";

export const draftRouter = Router();
draftRouter.use(authMiddleware);

// CRIT-1 defense — per-tenant daily outbound email cap + recipient
// allowlist. The draft approve+send path was an open mail relay before
// these gates: any tenant could send unlimited HTML to arbitrary
// recipients via SendGrid, blowing SPF/DKIM reputation in hours.
//
// Current ledger authority sets the cap: INDIVIDUAL 200/day, TEAM 500/day.
// Empty-ledger stable aliases normalize to these tiers; ambiguous legacy
// plans and expired grants resolve to MANUAL_REVIEW (zero). Hard ceiling —
// not configurable at the tenant level (yet). Counted in usage_meters
// under metric "emails_sent_today" with daily UTC period boundaries.
const EMAIL_DAILY_LIMITS: Record<string, number> = {
  FREE: 20,
  MANUAL_REVIEW: 0,
  INDIVIDUAL: 200,
  TEAM: 500,
  CREATOR: 200,
  PRO: 500,
  BUSINESS: 1000,
  ENTERPRISE: 5000,
};

/** Shared with the sequence runner: one daily number for every mail to a contact. */
export async function claimEmailQuota(tenantId: string): Promise<{ ok: boolean; sent: number; limit: number }> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { plan: true },
  });
  const plan = await getEffectivePlan(tenantId, tenant?.plan);
  const limit = EMAIL_DAILY_LIMITS[plan] ?? EMAIL_DAILY_LIMITS.FREE!;
  // A zero-cap plan must stop before INSERT: the conflict UPDATE predicate
  // cannot prevent a fresh row from being inserted at value=1.
  if (limit === 0) return { ok: false, sent: 0, limit };

  const now = new Date();
  // Daily UTC bucket — different metric from monthly run quota.
  const periodStart = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(),
  ));
  const periodEnd = new Date(periodStart.getTime() + 24 * 60 * 60 * 1000);

  // period_* are timestamp WITHOUT time zone holding UTC wall-clock values: convert
  // explicitly, the session time zone must not shift them (see claimQuota in metering.ts).
  // Atomic: insert a fresh daily row at value=1, or increment IFF still
  // under the limit. Same TOCTOU pattern as monthly run quota.
  const rows = await tenantTx((tx) => tx.$queryRaw<Array<{ value: number }>>`
    INSERT INTO usage_meters (id, tenant_id, metric, value, period_start, period_end, created_at, updated_at)
    VALUES (gen_random_uuid()::text, ${tenantId}, 'emails_sent_today', 1, ${periodStart}::timestamptz AT TIME ZONE 'UTC', ${periodEnd}::timestamptz AT TIME ZONE 'UTC', NOW(), NOW())
    ON CONFLICT (tenant_id, metric, period_start) DO UPDATE
      SET value = usage_meters.value + 1, updated_at = NOW()
      WHERE usage_meters.value < ${limit}
    RETURNING value
  `);

  if (rows.length === 0) {
    const current = await prisma.usageMeter.findUnique({
      where: {
        tenantId_metric_periodStart: { tenantId, metric: "emails_sent_today", periodStart },
      },
      select: { value: true },
    });
    return { ok: false, sent: current?.value ?? limit, limit };
  }
  return { ok: true, sent: rows[0]!.value, limit };
}

/**
 * Verify the recipient is in the tenant's CRM and not opted-out.
 *
 * Without this gate, an attacker can send HTML email through us to any
 * address (open relay). With it, they can only mail people who are
 * already in their own CRM — which means social-engineering the CRM
 * data, an audited operation. The unsubscribe gate respects KVKK/GDPR
 * Article 21 (right to object).
 */
async function isRecipientAllowed(actor: { tenantId: string; userId: string }, to: string): Promise<boolean> {
  const { tenantId } = actor;
  if (!to || typeof to !== "string") return false;
  const normalized = to.trim().toLowerCase();

  // Recipient must exist as a contact in this tenant's CRM.
  const contact = await prisma.contact.findFirst({
    where: {
      email: { equals: normalized, mode: "insensitive" },
      company: memberCompany(actor),
    },
    select: { id: true },
  });
  if (!contact) return false;

  // A recipient can have several Contact rows across this tenant's
  // companies. Any matching opt-out blocks delivery for the address.
  // So does the suppression list (unsubscribe link, bounce, complaint, manual),
  // for the whole tenant regardless of any CRM row.
  if (await hasOptedOut(tenantId, normalized)) return false;

  return true;
}

const createSchema = z.object({
  companyId: z.string(),
  type: z.enum(["SOCIAL_POST", "EMAIL", "BLOG_POST", "AD_COPY", "VIDEO_SCRIPT"]),
  title: z.string().min(1),
  content: z.record(z.string(), z.unknown()),
  channel: z.string().optional(),
  scheduledAt: z.string().datetime().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

// GET /api/v1/drafts?companyId=xxx
draftRouter.get("/", async (req, res, next) => {
  try {
    const { companyId, status } = req.query;
    const company = await prisma.company.findFirst({
      where: { id: companyId as string, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");

    const drafts = await prisma.draft.findMany({
      where: {
        companyId: company.id,
        ...(status && { status: status as any }),
      },
      orderBy: { createdAt: "desc" },
      take: LIST_TAKE,
    });
    res.json(capRows(res, drafts));
  } catch (err) { next(err); }
});

// POST /api/v1/drafts
draftRouter.post("/", async (req, res, next) => {
  try {
    const data = createSchema.parse(req.body);
    const company = await prisma.company.findFirst({
      where: { id: data.companyId, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");

    const draft = await prisma.draft.create({
      data: {
        ...data,
        content: data.content as any,
        metadata: data.metadata as any,
        scheduledAt: data.scheduledAt ? new Date(data.scheduledAt) : undefined,
      },
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "draft.create",
        resource: "draft",
        resourceId: draft.id,
      },
    });

    // Push to mobile companion app — `drafts` pref defaults to OFF
    // (signal-vs-noise) so most users won't see this. Power users can
    // toggle it on under Settings → Notifications in the mobile app.
    notifyTenantUsers(req.auth!.tenantId, "draft", {
      title: "New draft ready",
      body: data.title ?? "An AI draft is awaiting your review",
      localized: { title: "push.draftReadyTitle", body: data.title == null ? "push.draftReadyFallback" : undefined },
      data: { kind: "draft", id: draft.id, companyId: data.companyId },
    }).catch(() => {});

    res.status(201).json(draft);
  } catch (err) { next(err); }
});

/** The draft is no longer the one the client showed: nothing was approved or sent, read it again. */
const draftChanged = () => new AppError(409, "The draft changed after it was shown. Read it again.", undefined, "DRAFT_CHANGED");

const approveDraftSchema = z.object({
  send: z.boolean().optional(),
  // `updatedAt` of the draft the person read. Absent (older clients): no comparison.
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

const updateDraftSchema = z.object({
  title: z.string().optional(),
  content: z.any().optional(),
  // Approval and publication must pass through /:id/approve, where the
  // company lifecycle, recipient, quota, and delivery outcome are checked.
  status: z.enum(["REJECTED", "ARCHIVED"]).optional(),
  channel: z.string().optional(),
}).strict();

// PATCH /api/v1/drafts/:id
draftRouter.patch("/:id", async (req, res, next) => {
  try {
    const data = updateDraftSchema.parse(req.body);

    const draft = await prisma.draft.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!draft || draft.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Draft not found");
    }
    if (draft.status !== "PENDING") {
      throw new AppError(409, "Only pending drafts can be edited, rejected, or archived.");
    }

    // Edits and terminal decisions share /approve's PENDING compare-and-swap.
    // A stale edit cannot change the recorded content after send is claimed.
    const decision = await prisma.draft.updateMany({
      where: { id: draft.id, status: "PENDING", company: memberCompany(req.auth!) },
      data,
    });
    if (decision.count !== 1) throw new AppError(409, "Draft was already decided.");
    const updated = await prisma.draft.findUnique({ where: { id: draft.id, company: memberCompany(req.auth!) } });
    if (!updated) throw new AppError(404, "Draft not found");

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "draft.update",
        resource: "draft",
        resourceId: draft.id,
      },
    });

    res.json(updated);
  } catch (err) { next(err); }
});

// POST /api/v1/drafts/:id/approve — approve and optionally send a draft
draftRouter.post("/:id/approve", async (req, res, next) => {
  try {
    const draft = await prisma.draft.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!draft || draft.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Draft not found");
    }
    if (draft.status !== "PENDING") {
      throw new AppError(400, "Draft is not in PENDING status");
    }
    // The draft can remain pending after its company is paused or archived.
    // Check the company lifecycle before quota claims, external sends, or writes.
    if (draft.company.status !== "ACTIVE") {
      throw new AppError(409, "Activate the company before approving or publishing drafts.");
    }

    const { send, expectedUpdatedAt } = approveDraftSchema.parse(req.body ?? {});
    // The claim below matches this same updatedAt, so an edit after this line stops it too.
    const expected = expectedUpdatedAt === undefined ? null : new Date(expectedUpdatedAt).getTime();
    if (expected !== null && expected !== draft.updatedAt.getTime()) throw draftChanged();
    // B-06: email to CRM contacts stays off until OUTBOUND_EMAIL_ENABLED=true.
    // Refuse before any claim, quota or provider call; approve-only still works.
    if (send) assertOutboundFeatureEnabled("email");
    if (send && draft.type !== "EMAIL") {
      throw new AppError(422, "Publishing non-email drafts is unavailable until delivery is configured.");
    }

    // No mail service for contact mail: said before the claim, so the draft stays as it is.
    if (send && contactMailProblem()) {
      throw new AppError(503, "No mail service is set up for contact email. Nothing was sent.", undefined, "EMAIL_NOT_SET_UP");
    }

    // Body with the legal footer (opt-out link + sender address). Built before the
    // claim: missing legal config answers 422 LEGAL_CONFIG_MISSING with no state change.
    let outboundBody = "";
    // Reject invalid recipients before taking the one-time decision claim.
    const content = send && draft.content && typeof draft.content === "object" && !Array.isArray(draft.content)
      ? draft.content as { to?: unknown; subject?: unknown; body?: unknown }
      : null;
    if (send && !content) throw new AppError(400, "Email draft is missing to/subject/body in content");
    if (content) {
      if (typeof content.to !== "string" || !content.to.trim()
        || typeof content.subject !== "string" || !content.subject.trim()
        || typeof content.body !== "string" || !content.body.trim()) {
        throw new AppError(400, "Email draft is missing to/subject/body in content");
      }
      const allowed = await isRecipientAllowed(req.auth!, content.to);
      if (!allowed) {
        throw new AppError(
          403,
          "Recipient is not in your CRM, or has unsubscribed. Add them as a contact first.",
        );
      }
      outboundBody = appendLegalFooter(content.body, req.auth!.tenantId, content.to);
    }

    // Only one approver can move this draft out of PENDING. The recipient and
    // body were checked from this read; reject an intervening content edit
    // instead of sending a stale email under a newer recorded draft. Match
    // updatedAt too, including edits to the title or channel.
    const claim = await prisma.draft.updateMany({
      where: {
        id: draft.id,
        status: "PENDING",
        updatedAt: draft.updatedAt,
        content: { equals: draft.content === null ? Prisma.JsonNull : draft.content as Prisma.InputJsonValue },
        company: { ...memberCompany(req.auth!), status: "ACTIVE" },
      },
      data: { status: "APPROVED" },
    });
    if (claim.count !== 1) {
      // Nothing was written. Only the reason is looked up: an edit in between, or a decision.
      const now = expected === null ? null : await prisma.draft.findUnique({
        where: { id: draft.id, company: memberCompany(req.auth!) },
        select: { status: true, updatedAt: true },
      });
      if (now?.status === "PENDING" && now.updatedAt.getTime() !== expected) throw draftChanged();
      throw new AppError(409, "Draft was already decided or the company is inactive.");
    }

    let published = false;
    if (content) {
      // Quota is claimed only by the winner. If it refuses the send, restore
      // PENDING; no provider call has happened, so retry remains safe.
      try {
        const quota = await claimEmailQuota(req.auth!.tenantId);
        if (!quota.ok) {
          if (quota.limit === 0) {
            throw new AppError(403, "Email delivery is unavailable while the account is under manual review.");
          }
          throw new AppError(
            429,
            `Daily outbound email cap reached (${quota.sent}/${quota.limit}). Resets at 00:00 UTC.`,
          );
        }
      } catch (quotaErr) {
        await prisma.draft.updateMany({
          // The claim above asked for the membership; losing it meanwhile must not leave the draft claimed.
          where: { id: draft.id, status: "APPROVED", company: { tenantId: req.auth!.tenantId } },
          data: { status: "PENDING" },
        });
        throw quotaErr;
      }

      try {
        const { sendEmail } = await import("../../integrations/email");
        const receipt = await sendEmail({
          kind: "contact",
          to: content.to as string,
          subject: content.subject as string,
          body: outboundBody,
          outbound: { tenantId: req.auth!.tenantId },
        });
        // The adapter deliberately returns dev_* for its offline/no-key
        // logging path. That is not external delivery and cannot be PUBLISHED.
        if (!receipt?.messageId || receipt.messageId.startsWith("dev_")) {
          throw new Error("Email adapter did not confirm provider acceptance");
        }
        published = true;
      } catch (emailErr) {
        // A provider/network error can be ambiguous: it may have accepted
        // the message. Leave APPROVED claimed so a retry cannot send twice.
        const { logger } = await import("../../lib/logger");
        logger.error({ draftId: draft.id, error: emailErr }, "Draft email delivery outcome uncertain");
      }
    }

    const updated = await prisma.draft.update({
      where: { id: draft.id, company: { tenantId: req.auth!.tenantId } },
      data: {
        status: published ? "PUBLISHED" : "APPROVED",
        ...(published && { publishedAt: new Date() }),
      },
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: published ? "draft.publish" : send ? "draft.delivery_uncertain" : "draft.approve",
        resource: "draft",
        resourceId: draft.id,
      },
    });

    res.json(updated);
  } catch (err) { next(err); }
});
