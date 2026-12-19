import { memberCompany } from "../../lib/company-scope";
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { z } from "zod";
import { logger } from "../../lib/logger";
import { assertOutboundFeatureEnabled } from "../../lib/outbound-gates";
import { isEmailSuppressed } from "../../lib/email-suppression";
import { countActiveUnansweredEnrollments, isSpamLimitReached } from "../../lib/spam-guard";

export const outreachRouter = Router();
outreachRouter.use(authMiddleware);

const createSequenceSchema = z.object({
  companyId: z.string(),
  name: z.string().min(1),
  channel: z.enum(["EMAIL", "LINKEDIN", "TWITTER", "TIKTOK"]),
  steps: z.array(z.object({
    order: z.number(),
    channel: z.enum(["EMAIL", "LINKEDIN", "TWITTER", "TIKTOK"]),
    template: z.string(),
    delayHours: z.number().min(0),
    subject: z.string().optional(),
  })),
});

// GET /api/v1/outreach/sequences?companyId=xxx
outreachRouter.get("/sequences", async (req, res, next) => {
  try {
    const { companyId } = req.query;
    const company = await prisma.company.findFirst({
      where: { id: companyId as string, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");

    const sequences = await prisma.outreachSequence.findMany({
      where: { companyId: company.id },
      include: { _count: { select: { enrollments: true } } },
      orderBy: { createdAt: "desc" },
    });
    res.json(sequences);
  } catch (err) { next(err); }
});

// POST /api/v1/outreach/sequences
outreachRouter.post("/sequences", async (req, res, next) => {
  try {
    // B-06: creating or enrolling into sequences is off until
    // OUTREACH_SEQUENCES_ENABLED=true. Reads, reply and unsubscribe stay open.
    assertOutboundFeatureEnabled("outreach");
    const data = createSequenceSchema.parse(req.body);
    const company = await prisma.company.findFirst({
      where: { id: data.companyId, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");

    const sequence = await prisma.outreachSequence.create({
      data: {
        companyId: data.companyId,
        name: data.name,
        channel: data.channel,
        steps: data.steps as any,
      },
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "outreach.sequence_create",
        resource: "outreach_sequence",
        resourceId: sequence.id,
      },
    });

    res.status(201).json(sequence);
  } catch (err) { next(err); }
});

// POST /api/v1/outreach/sequences/:id/enroll — enroll a contact
outreachRouter.post("/sequences/:id/enroll", async (req, res, next) => {
  try {
    assertOutboundFeatureEnabled("outreach");
    const { contactId } = z.object({ contactId: z.string() }).parse(req.body);

    const sequence = await prisma.outreachSequence.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!sequence || sequence.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Sequence not found");
    }

    // CRIT-2 fix: contactId tenant scoping. The previous code took
    // contactId from the body and never validated it; an attacker could
    // enroll someone else's contact in their own sequence and trigger
    // outreach to that contact, billed against the victim's relationship
    // history. Verify the contact belongs to a company in the SAME tenant
    // as the sequence.
    const contact = await prisma.contact.findFirst({
      where: {
        id: contactId,
        company: memberCompany(req.auth!),
      },
      select: { id: true, companyId: true, email: true },
    });
    if (!contact) {
      throw new AppError(404, "Contact not found");
    }

    // Suppression list (unsubscribe, bounce, complaint, manual): never enrol.
    if (contact.email && (await isEmailSuppressed(req.auth!.tenantId, contact.email))) {
      await prisma.activityLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          actor: req.auth!.userId,
          action: "outreach.enroll_blocked_suppressed",
          resource: "contact",
          resourceId: contact.id,
          details: { sequenceId: sequence.id },
        },
      });
      throw new AppError(409, "Contact is on the suppression list and cannot be enrolled.", undefined, "RECIPIENT_SUPPRESSED");
    }
    // Optional further hardening: require the contact and sequence share
    // the same company (not just the same tenant). For now we accept
    // cross-company-within-tenant since some agencies want this.
    // if (contact.companyId !== sequence.companyId) ...

    // Spam protection: check unanswered outreach count (scoped to current tenant)
    const existingEnrollments = await countActiveUnansweredEnrollments(req.auth!.tenantId, contactId);

    if (isSpamLimitReached(existingEnrollments)) {
      throw new AppError(
        429,
        "Spam protection: contact has 3+ unanswered active sequences. Wait for a reply or remove existing enrollments.",
      );
    }

    const enrollment = await prisma.outreachEnrollment.create({
      data: {
        sequenceId: sequence.id,
        contactId,
        status: "ACTIVE",
        currentStep: 0,
      },
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "outreach.enroll",
        resource: "outreach_enrollment",
        resourceId: enrollment.id,
        details: { sequenceId: sequence.id, contactId },
      },
    });

    logger.info({ enrollmentId: enrollment.id, contactId }, "Contact enrolled in sequence");
    res.status(201).json(enrollment);
  } catch (err) { next(err); }
});

// GET /api/v1/outreach/enrollments?sequenceId=xxx
outreachRouter.get("/enrollments", async (req, res, next) => {
  try {
    const { sequenceId, status } = req.query;

    const enrollments = await prisma.outreachEnrollment.findMany({
      where: {
        sequenceId: sequenceId as string,
        ...(status && { status: status as any }),
        sequence: { company: memberCompany(req.auth!) },
      },
      include: { contact: true },
      orderBy: { createdAt: "desc" },
    });

    res.json(enrollments);
  } catch (err) { next(err); }
});

// POST /api/v1/outreach/enrollments/:id/reply — mark contact as replied
outreachRouter.post("/enrollments/:id/reply", async (req, res, next) => {
  try {
    const enrollment = await prisma.outreachEnrollment.findUnique({
      where: { id: req.params.id, sequence: { company: memberCompany(req.auth!) } },
      include: { sequence: { include: { company: true } }, contact: true },
    });
    if (!enrollment || enrollment.sequence.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Enrollment not found");
    }

    // Atomic unreplied -> replied transition: only the call that flips it
    // writes the spam-guard row, so repeats cannot inflate the counter. Both
    // writes share one transaction: if the log fails the flip rolls back and a
    // retry still counts. Spam guard (rule 6) reads `contactEmail`.
    // tenantTx, not prisma.$transaction (BRA-204 F1): both writes on one tenant-bound connection.
    await tenantTx(async (tx) => {
      const flipped = await tx.outreachEnrollment.updateMany({
        where: { id: enrollment.id, repliedAt: null },
        data: { repliedAt: new Date(), status: "COMPLETED" },
      });
      if (flipped.count === 1) {
        await tx.activityLog.create({
          data: {
            tenantId: req.auth!.tenantId,
            actor: req.auth!.userId,
            action: "outreach.reply_received",
            resource: "outreach_enrollment",
            resourceId: enrollment.id,
            details: { contactEmail: enrollment.contact?.email ?? null, contactId: enrollment.contactId },
          },
        });
      }
    });

    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /api/v1/outreach/enrollments/:id/unsubscribe
outreachRouter.post("/enrollments/:id/unsubscribe", async (req, res, next) => {
  try {
    const enrollment = await prisma.outreachEnrollment.findUnique({
      where: { id: req.params.id, sequence: { company: memberCompany(req.auth!) } },
      include: { sequence: { include: { company: true } } },
    });
    if (!enrollment || enrollment.sequence.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Enrollment not found");
    }

    await prisma.outreachEnrollment.update({
      where: { id: enrollment.id },
      data: { unsubscribedAt: new Date(), status: "UNSUBSCRIBED" },
    });

    res.json({ success: true });
  } catch (err) { next(err); }
});
