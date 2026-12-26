/**
 * What a person sees before an agent may enroll a contact: to whom, why it may be mailed, and every mail of the sequence.
 * The mails come from the stored sequence, the rest from the approved input; enroll.ts refuses when the two do not fit.
 * No words of our own in it: the card is shown in every language.
 */
import { z } from "zod";
import { prisma } from "../../lib/db";
import { normalizeEmail } from "../../lib/email-suppression";
import type { ApprovalArtifact } from "../approval/artifact";
import { consentBasisSchema, interpolateTemplate, mailSubject, sequenceSteps } from "./steps";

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

/**
 * One entry per input. When it does not fit the stored rows any more (a renamed contact, a changed address or sequence), the
 * card holds only what the agent asked for, without mails, and says so with "changed": enroll.ts would refuse it. An older
 * client reads "cut" and offers no yes either. Both rows have to be of the company that asks, as enroll.ts takes them: who
 * decides for one company reads nothing of another one. null = not a readable input of this tool.
 */
export async function enrollmentCards(tenantId: string, asks: Array<{ companyId: string | undefined; input: unknown }>): Promise<Array<ApprovalArtifact | null>> {
  const parsed = asks.map(({ input }) => enrollToolInput.safeParse(input).data ?? null);
  const known = parsed.filter((p) => p !== null);
  const companies = asks.flatMap(({ companyId }) => companyId ?? []);
  if (known.length === 0) return parsed.map(() => null);
  const sequences = await prisma.outreachSequence.findMany({
    where: { id: { in: known.map((p) => p.sequenceId) }, companyId: { in: companies }, company: { tenantId } },
    select: { id: true, companyId: true, name: true, steps: true, company: { select: { name: true } } },
  });
  const contacts = await prisma.contact.findMany({
    where: { id: { in: known.map((p) => p.contactId) }, companyId: { in: companies }, company: { tenantId } },
    select: { id: true, companyId: true, name: true, email: true },
  });
  return parsed.map((input, i) => {
    const { companyId } = asks[i]!;
    const sequence = sequences.find((s) => s.id === input?.sequenceId && s.companyId === companyId);
    const contact = contacts.find((c) => c.id === input?.contactId && c.companyId === companyId);
    const steps = sequenceSteps(sequence?.steps);
    if (!input) return null;
    const asked = {
      kind: "email" as const, source: "action" as const,
      shows: ["sequenceName", "contactName", "recipientEmail", "consentBasis"],
      title: `${input.sequenceName} → ${input.contactName} <${input.recipientEmail}>`,
    };
    // One line: a line break in it could look like another mail of the list.
    const basis = `“${input.consentBasis.replace(/\s+/g, " ")}”`;
    if (!sequence || !contact || !steps || !sameTarget(input, sequence, contact)) return { ...asked, title: asked.title.slice(0, 300), body: basis, cut: true, changed: true };
    const names = { contactName: input.contactName, companyName: sequence.company.name };
    const mails = steps.flatMap((s, i) => s.email
      ? [`${i + 1} · +${s.delayMs / 3_600_000} h · ${mailSubject(s, names)}\n${interpolateTemplate(s.body, names)}`]
      : []);
    return { ...asked, body: [basis, ...mails].join("\n\n") };
  });
}
