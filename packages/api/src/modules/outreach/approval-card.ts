/**
 * What a person sees before an agent may enroll a contact: to whom, why it may be mailed, and every mail of the sequence.
 * The mails come from the stored sequence, the rest from the approved input; enroll.ts refuses when the two do not fit.
 * No words of our own in it: the card is shown in every language.
 */
import { z } from "zod";
import { prisma } from "../../lib/db";
import { normalizeEmail } from "../../lib/email-suppression";
import type { ApprovalArtifact } from "../approval/artifact";
import { consentBasisSchema, interpolateTemplate, sequenceSteps } from "./steps";

export const ENROLL_TOOL = "email_send_sequence";

export const enrollToolInput = z.object({
  sequenceId: z.string().min(1), sequenceName: z.string(),
  contactId: z.string().min(1), contactName: z.string(), recipientEmail: z.string(),
  consentBasis: consentBasisSchema,
});
export type EnrollToolInput = z.infer<typeof enrollToolInput>;

/** Is what the person read what is stored? */
export function sameTarget(
  input: EnrollToolInput, sequence: { name: string }, contact: { name: string | null; email: string | null },
): boolean {
  return sequence.name === input.sequenceName && (contact.name ?? "") === input.contactName &&
    Boolean(contact.email?.trim()) && normalizeEmail(contact.email!) === normalizeEmail(input.recipientEmail);
}

/** One entry per input; null = it does not fit the stored rows, so there is nothing true to show. */
export async function enrollmentCards(tenantId: string, inputs: unknown[]): Promise<Array<ApprovalArtifact | null>> {
  const parsed = inputs.map((input) => enrollToolInput.safeParse(input).data ?? null);
  const known = parsed.filter((p) => p !== null);
  if (known.length === 0) return parsed.map(() => null);
  const sequences = await prisma.outreachSequence.findMany({
    where: { id: { in: known.map((p) => p.sequenceId) }, company: { tenantId } },
    select: { id: true, name: true, steps: true, company: { select: { name: true } } },
  });
  const contacts = await prisma.contact.findMany({
    where: { id: { in: known.map((p) => p.contactId) }, company: { tenantId } },
    select: { id: true, name: true, email: true },
  });
  return parsed.map((input) => {
    const sequence = sequences.find((s) => s.id === input?.sequenceId);
    const contact = contacts.find((c) => c.id === input?.contactId);
    const steps = sequenceSteps(sequence?.steps);
    if (!input || !sequence || !contact || !steps || !sameTarget(input, sequence, contact)) return null;
    const names = { contactName: input.contactName, companyName: sequence.company.name };
    const mails = steps.flatMap((s, i) => s.email
      ? [`${i + 1} · +${s.delayMs / 3_600_000} h · ${interpolateTemplate(s.subject ?? "", names)}\n${interpolateTemplate(s.body, names)}`]
      : []);
    return {
      kind: "email", source: "action",
      shows: ["sequenceName", "contactName", "recipientEmail", "consentBasis"],
      title: `${input.sequenceName} → ${input.contactName} <${input.recipientEmail}>`,
      body: [`“${input.consentBasis}”`, ...mails].join("\n\n"),
    };
  });
}
