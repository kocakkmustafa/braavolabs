/**
 * Outreach Sequence Runner — BullMQ worker that processes
 * outreach enrollment steps on a schedule.
 *
 * Each enrollment progresses through the sequence's steps, each with its own
 * delay. What is asked before a mail leaves: sequences.md.
 */

import { randomUUID } from "node:crypto";
import { Queue, Worker, type Job } from "bullmq";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { closureOfWork } from "../../lib/account-closure";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { assertRowIsReallyGone } from "../../lib/rls-switches";
import { registerWorker } from "../../lib/queue";
import { env } from "../../config/env";
import { sendEmail } from "../../integrations/email";
import { contactMailProblem } from "../../integrations/email-providers";
import {
  getOutboundLegalConfig,
  isOutboundFeatureEnabled,
  missingEmailLegalConfig,
} from "../../lib/outbound-gates";
import { appendLegalFooter } from "../../lib/outbound-footer";
import { ENROLL_ACTION, hasOptedOut, normalizeEmail } from "../../lib/email-suppression";
import { countUnansweredSends, DELIVERY_UNCERTAIN, isSpamLimitReached } from "../../lib/spam-guard";
import { claimEmailQuota } from "../draft/router";
import { readActiveLatches, scopeStopEnabled } from "../governance/scope-stop";
import { interpolateTemplate, mailSubject, sequenceSteps } from "./steps";

const QUEUE_NAME = "outreach-sequence";

// Parse REDIS_URL once and forward username/password to ioredis. The
// previous version dropped credentials, which works against an unprotected
// dev redis but throws "NOAUTH Authentication required" loops the moment
// the production redis enables `requirepass`.
const _redisUrl = new URL(env.REDIS_URL);
const connection = {
  host: _redisUrl.hostname || "localhost",
  port: parseInt(_redisUrl.port || "6379"),
  ...(_redisUrl.username ? { username: decodeURIComponent(_redisUrl.username) } : {}),
  ...(_redisUrl.password ? { password: decodeURIComponent(_redisUrl.password) } : {}),
};

export const outreachQueue = new Queue(QUEUE_NAME, { connection });

interface SequenceJobData {
  enrollmentId: string;
  tenantId?: string;
  /** The step this job was queued for. */
  step?: number;
}

/** The record of enroll.ts with details.consentBasis; read again before every mail. */
export { ENROLL_ACTION };
const HOUR_MS = 60 * 60 * 1000;
/** A send that takes longer than this has ended one way or the other. */
const SENDING_MS = 10 * 60 * 1000;
/** An add on a lost Redis connection waits for minutes; the caller is told after this. */
const ADD_TIMEOUT_MS = 10_000;

/** The enrollment of a job id from scheduleStep: `<enrollment>-<step>-<hour>`, with `-<uuid>` behind it for `again`. */
export const enrollmentOfJob = (jobId: string): string =>
  // The UUID first and as a whole: it has hyphens of its own, and its last parts can be digits only.
  jobId.replace(/-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, "").replace(/-\d+-\d+$/, "");

/**
 * Queue one step. A repeated job cannot send twice (the step is claimed in the database), so a failed one may be
 * tried again. The id holds the hour it is due: the same step is not queued twice for the same time. `again`: the job of
 * this hour is known to be gone; the queue keeps the ids of finished jobs and would drop the same one without a word.
 */
export async function scheduleStep(data: Required<SequenceJobData>, delayMs: number, again = false): Promise<void> {
  const added = outreachQueue.add("process-step", data, {
    delay: delayMs,
    jobId: `${data.enrollmentId}-${data.step}-${Math.floor((Date.now() + delayMs) / HOUR_MS)}${again ? `-${randomUUID()}` : ""}`,
    attempts: 5,
    backoff: { type: "exponential", delay: 5 * 60_000 },
    removeOnComplete: 100,
    removeOnFail: 50,
  });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Outreach queue did not answer")), ADD_TIMEOUT_MS);
  });
  try {
    await Promise.race([added, late]);
  } finally {
    clearTimeout(timer);
  }
  logger.info({ enrollmentId: data.enrollmentId, step: data.step, delayMs }, "Outreach step scheduled");
}

/**
 * The agents whose lock holds this enrollment: the one that made it. None for a person's enrollment; when the record does not
 * name the agent, any of the company.
 */
async function enrollingAgents(tenantId: string, companyId: string, enrolled: { actor: string; details: unknown }): Promise<string[]> {
  if (enrolled.actor !== "agent") return [];
  const { agentId } = (enrolled.details ?? {}) as { agentId?: unknown };
  if (typeof agentId === "string" && agentId) return [agentId];
  return (await prisma.agent.findMany({ where: { companyId, company: { tenantId } }, select: { id: true } })).map((a) => a.id);
}

/**
 * Process an enrollment step.
 */
export async function processSequenceStep(job: Job<SequenceJobData>): Promise<void> {
  const { enrollmentId } = job.data;

  // B-06: a queued step must never reach a contact while outreach or contact
  // email is disabled. The job is consumed without touching the enrollment,
  // so re-enabling later does not replay a backlog of stale sends.
  if (!isOutboundFeatureEnabled("outreach") || !isOutboundFeatureEnabled("email")) {
    logger.warn({ enrollmentId }, "Outreach step skipped — outreach/contact email disabled (B-06)");
    return;
  }

  // Flags on is not enough: without the founder-approved sender address and
  // opt-out text nothing may go out (LEGAL_CONFIG_MISSING). Logged, never silent;
  // like the flag gate the job is consumed without touching the enrollment.
  const missingLegal = missingEmailLegalConfig(getOutboundLegalConfig());
  if (missingLegal.length > 0) {
    logger.warn(
      { enrollmentId, missing: missingLegal, code: "LEGAL_CONFIG_MISSING" },
      "Outreach step skipped — legal config incomplete",
    );
    return;
  }

  const enrollment = await prisma.outreachEnrollment.findUnique({
    where: { id: enrollmentId, ...(job.data.tenantId ? { sequence: { company: { tenantId: job.data.tenantId } } } : {}) },
    include: {
      sequence: { include: { company: true } },
      contact: true,
    },
  });

  if (!enrollment) {
    await assertRowIsReallyGone();
    logger.warn({ enrollmentId }, "Enrollment not found — skipping");
    return;
  }

  if (enrollment.status !== "ACTIVE") {
    logger.info({ enrollmentId, status: enrollment.status }, "Enrollment not active — skipping");
    return;
  }

  const { contact, currentStep, sequence } = enrollment;
  const { company } = sequence;
  const { tenantId } = company;
  const step = job.data.step ?? currentStep;

  /** Moves the enrollment only while it is still active: an opt-out that came in meanwhile always wins. */
  const move = async (data: Prisma.OutreachEnrollmentUpdateManyMutationInput, at?: number): Promise<boolean> => {
    const moved = await prisma.outreachEnrollment.updateMany({
      where: {
        id: enrollmentId, status: "ACTIVE", ...(at === undefined ? {} : { currentStep: at }),
        sequence: { company: { tenantId } },
      },
      data,
    });
    return moved.count === 1;
  };
  const record = (action: string, details: Prisma.InputJsonObject) =>
    prisma.activityLog.create({
      data: { tenantId, actor: "system", action, resource: "outreach_enrollment", resourceId: enrollmentId, details },
    });
  /** Ends in PAUSED: nothing more is sent, and the reason stands in the activity log. */
  const pause = async (reason: string): Promise<void> => {
    await move({ status: "PAUSED" });
    await record("outreach.paused", { step, reason });
    logger.warn({ enrollmentId, step, reason }, "Outreach sequence paused");
  };
  /** Not now: the same step is asked again later, with every check. */
  const hold = async (reason: string, delayMs: number): Promise<void> => {
    await scheduleStep({ tenantId, enrollmentId, step }, delayMs);
    logger.info({ enrollmentId, step, reason }, "Outreach step held");
  };

  // Nobody in the workspace has an open account any more: nothing goes out in its name.
  if (await closureOfWork(tenantId)) return pause("account_closed");

  const steps = sequenceSteps(sequence.steps);
  if (!steps) return pause("steps_unreadable");

  const finishOrGoOn = async (): Promise<void> => {
    if (step + 1 < steps.length) {
      await scheduleStep({ tenantId, enrollmentId, step: step + 1 }, steps[step + 1].delayMs);
      return;
    }
    await move({ status: "COMPLETED" });
    logger.info({ enrollmentId }, "Outreach sequence completed");
  };

  if (step < currentStep) {
    // This step was claimed before and the job came again. Recorded = done, only what follows may be missing. Not
    // recorded = the process ended around the send: it may have gone out, so it is not repeated and a person looks.
    const done = await prisma.activityLog.findFirst({
      where: {
        tenantId, resource: "outreach_enrollment", resourceId: enrollmentId,
        action: { in: ["outreach.email_sent", "outreach.step_skipped"] }, details: { path: ["step"], equals: step },
      },
      select: { id: true },
    });
    if (!done && steps[step]?.email !== false) {
      // Another job may be sending it right now: this one is tried again later.
      if (Date.now() - (enrollment.lastSentAt?.getTime() ?? 0) < SENDING_MS) throw new Error("Outreach step is being sent by another job");
      return pause(DELIVERY_UNCERTAIN);
    }
    if (step + 1 === currentStep) await finishOrGoOn();
    return;
  }
  if (step > currentStep) {
    logger.warn({ enrollmentId, step, currentStep }, "Outreach step is not due — skipping");
    return;
  }
  if (step >= steps.length) {
    await move({ status: "COMPLETED" });
    logger.info({ enrollmentId }, "Outreach sequence completed");
    return;
  }

  // --- Who enrolled this contact, and why may it be mailed? Without that record nothing goes out. ---
  const enrolled = await prisma.activityLog.findFirst({
    where: { tenantId, action: ENROLL_ACTION, resource: "outreach_enrollment", resourceId: enrollmentId },
    select: { actor: true, details: true },
  });
  const agreed = (enrolled?.details ?? {}) as { consentBasis?: unknown; contactEmail?: unknown; contactName?: unknown };
  if (!enrolled || typeof agreed.consentBasis !== "string" || !agreed.consentBasis.trim()) return pause("consent_not_recorded");

  // --- A stopped or paused company, or a locked agent for what it enrolled, sends nothing; the sequence goes on when it does. ---
  if (scopeStopEnabled()) {
    const stops = await readActiveLatches(prisma, tenantId, [
      { resource: "tenant", resourceId: tenantId },
      { resource: "company", resourceId: company.id },
      ...(await enrollingAgents(tenantId, company.id, enrolled)).map((resourceId) => ({ resource: "agent" as const, resourceId })),
    ]);
    if (stops.length > 0) return hold(stops.some((s) => s.resource !== "agent") ? "global_stop" : "agent_locked", HOUR_MS);
  }
  if (company.status === "PAUSED" || !sequence.enabled) return hold("company_or_sequence_paused", HOUR_MS);
  if (company.status !== "ACTIVE") return pause("company_not_active");

  const current = steps[step];
  if (!current.email) {
    // LinkedIn, X and TikTok steps are work for a person: said in the log, not counted as sent.
    if (!(await move({ currentStep: step + 1 }, step))) return;
    await record("outreach.step_skipped", { step, reason: "not_an_email_step" });
    return finishOrGoOn();
  }
  const to = contact.email?.trim();
  if (!to) return pause("contact_without_email");
  const recipientEmail = normalizeEmail(to);
  // The consent was given for one address; a CRM import or an edit can put another one there.
  if (recipientEmail !== agreed.contactEmail) return pause("address_changed");

  // --- An opted-out / bounced / complained address is never mailed ---
  if (await hasOptedOut(tenantId, to)) {
    logger.warn({ enrollmentId }, "Recipient has opted out — stopping sequence");
    await move({ status: "UNSUBSCRIBED", unsubscribedAt: new Date() });
    await record("outreach.suppressed_skip", { contactEmail: recipientEmail });
    return;
  }

  // --- Spam check: max 3 unanswered sends to same email ---
  if (isSpamLimitReached(await countUnansweredSends(tenantId, to))) {
    logger.warn({ enrollmentId }, "Spam protection: 3+ unanswered emails — stopping sequence");
    await move({ status: "COMPLETED" });
    await record("outreach.spam_stop", { reason: "3+ unanswered emails", contactEmail: recipientEmail });
    return;
  }

  // Built before anything is claimed: a mail that cannot be built was not sent, so its step just waits.
  // The name of the enrollment, not the one of now: an agent may change a contact without asking.
  const names = { contactName: typeof agreed.contactName === "string" ? agreed.contactName : "", companyName: company.name };
  let body: string;
  try {
    // Opt-out link + sender address from the configured legal texts.
    body = appendLegalFooter(interpolateTemplate(current.body, names, escapeHtml), tenantId, to);
  } catch (err) {
    logger.error({ err, enrollmentId, step }, "Outreach mail could not be built");
    return hold("mail_not_ready", HOUR_MS);
  }
  const problem = contactMailProblem();
  if (problem) {
    logger.error({ enrollmentId, step, reason: problem }, "Outreach mail has no mail service");
    return hold("mail_not_ready", HOUR_MS);
  }

  // --- The daily number of the plan, shared with drafts. Full (or an account under review): again after 00:00 UTC. ---
  if (!(await claimEmailQuota(tenantId)).ok) {
    const now = new Date();
    const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return hold("daily_email_limit", tomorrow - now.getTime() + 60_000);
  }

  // --- Claim, then send: whoever moves the step sends it, once. ---
  if (!(await move({ currentStep: step + 1, lastSentAt: new Date() }, step))) {
    logger.info({ enrollmentId, step }, "Outreach step taken or enrollment ended meanwhile — not sent");
    return;
  }
  try {
    const receipt = await sendEmail({
      kind: "contact",
      to,
      subject: mailSubject(current, names),
      body,
      outbound: { tenantId },
    });
    // dev_ = the adapter only wrote a log line, nothing left this process.
    if (!receipt?.messageId || receipt.messageId.startsWith("dev_")) throw new Error("no provider accepted the mail");
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error({ enrollmentId, step, error }, "Outreach step failed");
    // Refused, or perhaps accepted: never sent again by itself, a person looks.
    return pause(DELIVERY_UNCERTAIN);
  }

  await record("outreach.email_sent", { step, recipientEmail, ...(current.subject ? { subject: current.subject } : {}) });
  await finishOrGoOn();
  logger.info({ enrollmentId, step }, "Outreach step processed");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Initialize the outreach sequence worker.
 *
 * concurrency=1 — outreach sends emails through the provider of EMAIL_PROVIDER; all of them
 * throttle bursts and damage sender reputation under sustained parallel
 * sends to the same recipient domain. A single-worker queue serializes
 * sends and lets the per-template/per-day caps elsewhere in the runner
 * do their job. Bump only if a real per-domain rate limiter is added.
 *
 * lockDuration=600s — outreach steps include LLM personalisation calls
 * that can take >30s; the BullMQ default lock would expire mid-call and
 * the job would be re-picked up while the original was still running.
 */
export function initOutreachWorker(): void {
  // BR-P0-004: this worker builds its Worker directly rather than through
  // createWorker (it needs a bespoke lockDuration), so it binds its own scope:
  // the tenant the job was queued for. Only a job without one runs system-scoped.
  const scopedProcessor = (job: Job<SequenceJobData>) =>
    job.data.tenantId
      ? runWithTenant(job.data.tenantId, () => processSequenceStep(job))
      : runWithoutTenant(`worker:${QUEUE_NAME}`, () => processSequenceStep(job));

  const worker = new Worker(QUEUE_NAME, scopedProcessor, {
    connection,
    concurrency: 1,
    lockDuration: 600_000,
    stalledInterval: 60_000,
    maxStalledCount: 1,
  });

  // Drained on shutdown together with the other workers (queue.closeWorkers).
  registerWorker(worker);

  worker.on("completed", (job) => {
    logger.debug({ jobId: job.id }, "Outreach job completed");
  });

  worker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, error: err }, "Outreach job failed");
  });

  logger.info("Outreach sequence worker initialized");
}
