/** The enrollments of one company that stand still, each with the reason and whether a person may start it again. Rules: sequences.md. */
import { prisma } from "../../lib/db";
import { getOutboundLegalConfig, isOutboundFeatureEnabled, missingEmailLegalConfig } from "../../lib/outbound-gates";
import { DELIVERY_UNCERTAIN } from "../../lib/spam-guard";
import { JOB_LOST } from "./lost-steps";

/** Every reason the runner and the sweep write into `outreach.paused`. Anything else is answered as null, never passed on. */
export const PAUSE_REASONS = [
  JOB_LOST, DELIVERY_UNCERTAIN, "consent_not_recorded", "contact_without_email", "address_changed", "company_not_active",
  "steps_unreadable", "account_closed",
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export interface PausedEnrollment {
  id: string;
  sequence: string;
  contact: { name: string | null; email: string | null };
  /** The step it stopped at, from 1. Null: not recorded. */
  step: number | null;
  reason: PauseReason | null;
  pausedAt: string | null;
  /** `POST /outreach/enrollments/:id/resume` takes this one. */
  resumable: boolean;
}

export interface PausedPage {
  /** False while sequences are switched off: nothing is read then. */
  available: boolean;
  /** False while mails cannot be sent at all: starting again would be refused. */
  canResume: boolean;
  enrollments: PausedEnrollment[];
  /** Give it back as `after` for the older ones; null at the end. */
  next: string | null;
}

export const PAUSED_PAGE = 50;

/** Newest first. The caller has checked that the person may see the company. */
export async function pausedEnrollments(tenantId: string, companyId: string, after?: string): Promise<PausedPage> {
  if (!isOutboundFeatureEnabled("outreach")) return { available: false, canResume: false, enrollments: [], next: null };
  const canResume = isOutboundFeatureEnabled("email") && missingEmailLegalConfig(getOutboundLegalConfig()).length === 0;
  const found = await prisma.outreachEnrollment.findMany({
    where: { status: "PAUSED", sequence: { company: { id: companyId, tenantId } }, ...(after === undefined ? {} : { id: { lt: after } }) },
    select: { id: true, sequence: { select: { name: true } }, contact: { select: { name: true, email: true } } },
    orderBy: { id: "desc" },
    take: PAUSED_PAGE + 1,
  });
  const rows = found.slice(0, PAUSED_PAGE);
  const pauses = rows.length === 0 ? [] : await prisma.activityLog.findMany({
    where: { tenantId, action: "outreach.paused", resource: "outreach_enrollment", resourceId: { in: rows.map((r) => r.id) } },
    select: { resourceId: true, details: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    distinct: ["resourceId"],
  });
  const last = new Map(pauses.map((p) => [p.resourceId, p]));
  return {
    available: true,
    canResume,
    enrollments: rows.map(({ id, sequence, contact }) => {
      const pause = last.get(id);
      const { reason, step } = (pause?.details ?? {}) as { reason?: unknown; step?: unknown };
      const known = PAUSE_REASONS.find((r) => r === reason) ?? null;
      return {
        id, sequence: sequence.name, contact: { name: contact.name, email: contact.email },
        step: typeof step === "number" && Number.isSafeInteger(step) && step >= 0 ? step + 1 : null,
        reason: known, pausedAt: pause?.createdAt.toISOString() ?? null, resumable: known === JOB_LOST,
      };
    }),
    next: found.length > PAUSED_PAGE ? rows.at(-1)!.id : null,
  };
}
