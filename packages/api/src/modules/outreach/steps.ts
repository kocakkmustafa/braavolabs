import { z } from "zod";

/**
 * What a sequence says, read from its stored JSON. The API stores { order, channel, template, delayHours, subject };
 * the runner used to read only { type, subject, body, delayDays }, a form no route ever wrote. Both are accepted.
 */
export const MAX_DELAY_HOURS = 365 * 24;
export const MAX_STEPS = 50;
const HOUR_MS = 60 * 60 * 1000;

export interface SequenceStep {
  /** Only email steps are sent. A LinkedIn, X or TikTok step is work for a person. */
  email: boolean;
  subject?: string;
  body: string;
  /** Counted from the step before it, for the first one from the enrollment. */
  delayMs: number;
}

/** null = at least one step cannot be understood: then nothing of the sequence may go out. */
export function sequenceSteps(raw: unknown): SequenceStep[] | null {
  if (!Array.isArray(raw)) return null;
  const rows = raw.map((r) => (r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : {}));
  if (rows.every((r) => typeof r.order === "number")) rows.sort((a, b) => (a.order as number) - (b.order as number));
  const steps: SequenceStep[] = [];
  for (const row of rows) {
    const kind = row.channel ?? row.type;
    const body = row.template ?? row.body;
    const hours = row.delayHours ?? (typeof row.delayDays === "number" ? row.delayDays * 24 : row.delayDays ?? 72);
    if (typeof kind !== "string" || typeof body !== "string") return null;
    if (typeof hours !== "number" || !(hours >= 0 && hours <= MAX_DELAY_HOURS)) return null;
    if (row.subject != null && typeof row.subject !== "string") return null;
    const email = kind.toLowerCase() === "email";
    if (email && !body.trim()) return null;
    steps.push({ email, body, delayMs: Math.round(hours * HOUR_MS), ...(row.subject ? { subject: row.subject as string } : {}) });
  }
  return steps;
}

/** The subject of one mail, also of a step that has none: the person who approves reads the one that is sent. */
export function mailSubject(step: Pick<SequenceStep, "subject">, vars: { contactName: string; companyName: string }): string {
  return step.subject ? interpolateTemplate(step.subject, vars) : `Message from ${vars.companyName}`;
}

/** When and how the contact agreed. Kept with the enrollment; without it nothing is ever sent. */
export const consentBasisSchema = z.string().trim().min(3).max(500);

/**
 * Simple template interpolation: {{variable}} → value.
 */
export function interpolateTemplate(
  template: string,
  vars: Record<string, string>,
  encode: (value: string) => string = (value) => value,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => encode(vars[key] ?? ""));
}
