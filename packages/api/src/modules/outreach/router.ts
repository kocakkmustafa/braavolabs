import { assertSeat } from "../team-seats/gate";
import { memberCompany } from "../../lib/company-scope";
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { z } from "zod";
import { assertOutboundFeatureEnabled } from "../../lib/outbound-gates";
import { normalizeEmail, optOutContact } from "../../lib/email-suppression";
import { assertSequencesCanSend, enrollContact } from "./enroll";
import { resumeLost } from "./lost-steps";
import { pausedEnrollments } from "./paused";
import { consentBasisSchema, MAX_DELAY_HOURS, MAX_STEPS } from "./steps";

export const outreachRouter = Router();
outreachRouter.use(authMiddleware);

const createSequenceSchema = z.object({
  companyId: z.string(),
  name: z.string().min(1),
  channel: z.enum(["EMAIL", "LINKEDIN", "TWITTER", "TIKTOK"]),
  steps: z.array(z.object({
    order: z.number(),
    channel: z.enum(["EMAIL", "LINKEDIN", "TWITTER", "TIKTOK"]),
    template: z.string().regex(/\S/, "Write the text of the step"),
    delayHours: z.number().min(0).max(MAX_DELAY_HOURS),
    subject: z.string().optional(),
  })).min(1).max(MAX_STEPS),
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
    assertSequencesCanSend();
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): the mails then go by themselves
    const { contactId, consentBasis } = z.object({ contactId: z.string(), consentBasis: consentBasisSchema }).parse(req.body);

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
      select: { id: true, companyId: true, email: true, name: true },
    });
    if (!contact) {
      throw new AppError(404, "Contact not found");
    }

    // Optional further hardening: require the contact and sequence share
    // the same company (not just the same tenant). For now we accept
    // cross-company-within-tenant since some agencies want this.
    // if (contact.companyId !== sequence.companyId) ...

    const enrollment = await enrollContact({
      tenantId: req.auth!.tenantId, actor: req.auth!.userId, sequence, contact, consentBasis,
    });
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

// GET /api/v1/outreach/paused?companyId=xxx&after=xxx — which enrollments of a company stand still, and why
outreachRouter.get("/paused", async (req, res, next) => {
  try {
    const { companyId, after } = z.object({ companyId: z.string().min(1), after: z.string().min(1).optional() }).parse(req.query);
    const company = await prisma.company.findFirst({ where: { id: companyId, ...memberCompany(req.auth!) }, select: { id: true } });
    if (!company) throw new AppError(404, "Company not found");
    res.json(await pausedEnrollments(req.auth!.tenantId, company.id, after));
  } catch (err) { next(err); }
});

// POST /api/v1/outreach/enrollments/:id/resume — a person starts an enrollment again whose step was lost and too late
outreachRouter.post("/enrollments/:id/resume", async (req, res, next) => {
  try {
    assertSequencesCanSend();
    const { tenantId, userId } = req.auth!;
    await assertSeat(tenantId, userId); // EK4-04 (TEAM_SEATS): the mails then go by themselves
    const enrollment = await prisma.outreachEnrollment.findFirst({
      where: { id: req.params.id, sequence: { company: memberCompany(req.auth!) } },
      select: { id: true },
    });
    if (!enrollment) throw new AppError(404, "Enrollment not found");
    await resumeLost(tenantId, userId, enrollment.id);
    res.json({ success: true });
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
      const row = { id: enrollment.id, repliedAt: null, sequence: { company: { tenantId: req.auth!.tenantId } } };
      const ended = await tx.outreachEnrollment.updateMany({
        where: { ...row, status: { not: "UNSUBSCRIBED" } },
        data: { repliedAt: new Date(), status: "COMPLETED" },
      });
      // A reply never takes an opt-out back: such a row keeps its status.
      const flipped = ended.count === 1
        ? ended
        : await tx.outreachEnrollment.updateMany({ where: { ...row, status: "UNSUBSCRIBED" }, data: { repliedAt: new Date() } });
      if (flipped.count === 1) {
        await tx.activityLog.create({
          data: {
            tenantId: req.auth!.tenantId,
            actor: req.auth!.userId,
            action: "outreach.reply_received",
            resource: "outreach_enrollment",
            resourceId: enrollment.id,
            details: { contactEmail: enrollment.contact?.email ? normalizeEmail(enrollment.contact.email) : null, contactId: enrollment.contactId },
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
      include: { sequence: { include: { company: true } }, contact: { select: { id: true, email: true } } },
    });
    if (!enrollment || enrollment.sequence.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Enrollment not found");
    }

    // The person opted out, not one row: every address they were enrolled with goes on the list and their other sequences end too.
    const { tenantId } = req.auth!;
    await prisma.outreachEnrollment.updateMany({
      where: { id: enrollment.id, sequence: { company: { tenantId } } },
      data: { unsubscribedAt: new Date(), status: "UNSUBSCRIBED" },
    });
    await optOutContact(tenantId, enrollment.contact);

    res.json({ success: true });
  } catch (err) { next(err); }
});
