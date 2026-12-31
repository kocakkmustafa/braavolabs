/**
 * Enrolling a contact, for the route (a person) and the agent tool (after a person's approval). It writes who enrolled
 * the contact and why it may be mailed, then puts the first step in the queue. The runner reads that record again
 * before every mail. Rules and limits: sequences.md.
 */
import { prisma, tenantTx } from "../../lib/db";
import { ENROLL_ACTION, hasOptedOut, normalizeEmail } from "../../lib/email-suppression";
import { logger } from "../../lib/logger";
import { appendLegalFooter } from "../../lib/outbound-footer";
import { assertOutboundFeatureEnabled, legalConfigMissingError, missingEmailLegalConfig } from "../../lib/outbound-gates";
import { countActiveUnansweredEnrollments, isSpamLimitReached } from "../../lib/spam-guard";
import type { ToolCallContext } from "../../lib/tool-call-context";
import { AppError } from "../../middleware/error";
import { enrollToolInput, sameTarget } from "./approval-card";
import { scheduleStep } from "./sequence-runner";
import { sequenceSteps } from "./steps";

/** The runner drops a step while one of these is missing, so nobody is enrolled into a sequence that cannot send. */
export function assertSequencesCanSend(): void {
  assertOutboundFeatureEnabled("outreach");
  assertOutboundFeatureEnabled("email");
  if (missingEmailLegalConfig().length > 0) throw legalConfigMissingError();
}

interface EnrollInput {
  tenantId: string;
  /** User id, or "agent". */
  actor: string;
  sequence: { id: string; steps: unknown; enabled: boolean; company: { status: string } };
  contact: { id: string; email: string | null; name: string | null };
  consentBasis: string;
  runId?: string;
  /** The agent that enrolled the contact: its lock holds the sequence (sequence-runner.ts). */
  agentId?: string;
}

export async function enrollContact({ tenantId, actor, sequence, contact, consentBasis, runId, agentId }: EnrollInput) {
  if (sequence.company.status !== "ACTIVE" || !sequence.enabled) {
    throw new AppError(409, "Activate the company and the sequence before enrolling contacts.", undefined, "SEQUENCE_INACTIVE");
  }
  const steps = sequenceSteps(sequence.steps);
  if (!steps?.some((s) => s.email)) {
    throw new AppError(422, "This sequence has no email step that can be sent.", undefined, "SEQUENCE_NOT_SENDABLE");
  }
  const email = contact.email?.trim();
  if (!email) throw new AppError(422, "The contact has no email address.", undefined, "CONTACT_WITHOUT_EMAIL");
  appendLegalFooter("", tenantId, email); // refuses while no opt-out link can be made

  // Opted out (unsubscribe, bounce, complaint, manual): never enrol.
  if (await hasOptedOut(tenantId, email)) {
    await prisma.activityLog.create({
      data: {
        tenantId, actor, action: "outreach.enroll_blocked_suppressed", resource: "contact", resourceId: contact.id,
        details: { sequenceId: sequence.id },
      },
    });
    throw new AppError(409, "Contact is on the suppression list and cannot be enrolled.", undefined, "RECIPIENT_SUPPRESSED");
  }
  // Spam protection: unanswered outreach count (scoped to the tenant)
  if (isSpamLimitReached(await countActiveUnansweredEnrollments(tenantId, contact.id))) {
    throw new AppError(
      429,
      "Spam protection: contact has 3+ unanswered active sequences. Wait for a reply or remove existing enrollments.",
    );
  }

  const enrollment = await tenantTx(async (tx) => {
    const row = await tx.outreachEnrollment.create({
      data: { sequenceId: sequence.id, contactId: contact.id, status: "ACTIVE", currentStep: 0 },
    });
    await tx.activityLog.create({
      data: {
        tenantId, actor, action: ENROLL_ACTION, resource: "outreach_enrollment", resourceId: row.id,
        details: {
          sequenceId: sequence.id, contactId: contact.id, consentBasis, ...(runId ? { runId } : {}), ...(agentId ? { agentId } : {}),
          // The runner mails this address only, under this name.
          contactEmail: normalizeEmail(email), contactName: contact.name ?? "",
        },
      },
    });
    return row;
  }).catch((err: { code?: string }) => {
    if (err?.code === "P2002") throw new AppError(409, "The contact is already enrolled in this sequence.", undefined, "ALREADY_ENROLLED");
    throw err;
  });

  try {
    await scheduleStep({ tenantId, enrollmentId: enrollment.id, step: 0 }, steps[0].delayMs);
  } catch (err) {
    // Without its first step the enrollment would stand still for ever and could not be made again. Nothing was sent.
    logger.error({ err, enrollmentId: enrollment.id }, "First outreach step could not be queued");
    const undone = await prisma.outreachEnrollment.deleteMany({
      where: { id: enrollment.id, status: "ACTIVE", currentStep: 0, sequence: { company: { tenantId } } },
    });
    // The job did arrive and has moved the enrollment already.
    if (undone.count === 0) return enrollment;
    await prisma.activityLog.create({
      data: {
        tenantId, actor, action: "outreach.enroll_undone", resource: "contact", resourceId: contact.id,
        details: { sequenceId: sequence.id, enrollmentId: enrollment.id, reason: "queue_unavailable" },
      },
    });
    throw new AppError(503, "The sequence could not be started. Try again.", undefined, "OUTREACH_QUEUE_UNAVAILABLE");
  }
  logger.info({ enrollmentId: enrollment.id, contactId: contact.id }, "Contact enrolled in sequence");
  return enrollment;
}


/** The executor has a person's approval by now (alwaysRequiresApproval). Both ids must belong to the acting company. */
export async function enrollFromTool(input: unknown, context: ToolCallContext | undefined) {
  assertSequencesCanSend();
  if (!context?.runId) throw new AppError(409, "Enrolling needs an approved step of a run.");
  const approved = enrollToolInput.parse(input);
  const { sequenceId, contactId, consentBasis } = approved;
  const company = { id: context.companyId, tenantId: context.tenantId };
  const sequence = await prisma.outreachSequence.findFirst({
    where: { id: sequenceId, company }, include: { company: { select: { status: true } } },
  });
  if (!sequence) throw new AppError(404, "Sequence not found");
  const contact = await prisma.contact.findFirst({ where: { id: contactId, company }, select: { id: true, email: true, name: true } });
  if (!contact) throw new AppError(404, "Contact not found");
  // A person approved what the card says, so it has to be right about whom and what.
  if (!sameTarget(approved, sequence, contact)) {
    throw new AppError(409, "The approved recipient or sequence name is not the stored one.", undefined, "APPROVED_TARGET_DIFFERS");
  }
  const step = context.runStepId ? await prisma.runStep.findFirst({
    where: { id: context.runStepId, runId: context.runId, run: { pipeline: { company } } }, select: { agentId: true },
  }) : null;
  return enrollContact({ tenantId: context.tenantId, actor: "agent", sequence, contact, consentBasis, runId: context.runId,
    ...(step?.agentId ? { agentId: step.agentId } : {}) });
}
