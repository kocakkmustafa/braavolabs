/**
 * Approval Expiry Cron — auto-rejects approvals that have been pending
 * for too long. Without this, a forgotten approval pins a run in
 * WAITING_APPROVAL forever, which on the Free plan permanently consumes
 * one of the tenant's 10/month run quotas (since claimQuota() at the
 * enqueue site is what burns the slot).
 *
 * Behaviour:
 *   1. Find approvals where status=PENDING and the earlier of their explicit deadline and 24h age reached.
 *   2. Atomically flip them to REJECTED (decided_by stays NULL; the closer goes to metadata.closedBy).
 *   3. Cancel the linked run, ONLY if it is still WAITING_APPROVAL (a finished/running/paused run is left alone).
 *   4. Log the auto-action so the user sees it in their activity feed.
 *
 * HANDOFF exception (E3 §2.5 — B6.1): a HANDOFF approval is a devir PROPOSAL,
 * not the run itself. Expiring it flips the approval to REJECTED but does NOT
 * touch the run (it stays FAILED) and does NOT cancel the ledger — the ledger
 * stays OPEN so the operator can still claim it from web/CLI indefinitely. The
 * generic "run → CANCELLED" branch would otherwise strand the ledger on a
 * CANCELLED run that manual handoff can never re-open.
 *
 * SANDBOX_ESCAPE exception (BRA-P2-02c, KARAR-A3): expiry = escape denied. The
 * approval is REJECTED but the run is NOT cancelled; it goes through the same
 * `resumeAfterEscapeDenied` as a human reject (agent told once per approval; the
 * run resumes only if truly WAITING_APPROVAL with no other open gate).
 *
 * Site permission exception (ONY-06 d): an unanswered question gives no permission and
 * says nothing about the run, which is never cancelled for it.
 *
 * APPROVALS_WAIT (OTO-02, default OFF): a card then has no limit of ours. gone-sweep.ts looks after the waiting ones; the rule
 * above is left for what cannot wait (a site question, the grant of a phone) and for the time an outside program set itself.
 * With the switch OFF again the rule covers every row, also one that was allowed to wait.
 *
 * Idempotent — re-running this cron twice in the same minute won't
 * double-cancel anything because each transition uses
 * `updateMany({ where: { status: PENDING } })`.
 */

import type { ApprovalType, Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { wakeAfterClose } from "../../lib/lock-wake";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { transitionRun } from "../run/transition";
import { resumeAfterEscapeDenied } from "./escape-denied";
import { endQuestions, isPermissionQuestion } from "./open-gate";
import { grantClock } from "./grant-clock";
import { sweepWaitingCards } from "./gone-sweep";
import { remindOfWaiting } from "./reminder";
import { mayWait } from "./open-ended";
import { approvalsWait } from "./wait-switch";
import { OUTSIDE_ASK } from "../external/outside-ask-text";
import { expiryNotificationsEnabled } from "./expiry-notifications";
import { notifyTenantUsers, notifyUser } from "../../services/push";
import { closeLapsedReviews, isOrderedReviewGateEnabled } from "../pipeline/ordered-review-gate";
import { sweepLapsedProposals } from "../run/proposal-end";
import { pairingAuthority } from "../../lib/device-credential-store";
import { enqueueRun } from "../pipeline/runner";
import { revertRunAfterEnqueueFailure } from "../run/resume";
import { sampleStoredBytes } from "../../lib/hosted-usage";

const EXPIRY_INTERVAL_MS = 60 * 60 * 1000; // run hourly
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Exported for unit tests (E3/T3 — B6.1 HANDOFF branch). Not part of the
 * public cron surface; initApprovalExpiryCron drives it on the timer. `only`: the cards of
 * these tenants, for tests that share a database with others. */
export async function runApprovalExpiry(only?: string[]): Promise<void> {
  // BR-P0-004: a cron sweep spans every tenant by design, so it has no single
  // tenant to bind. Marked here (on the exported entry point rather than the
  // timer) so direct callers — tests, manual invocations — are scoped too.
  return runWithoutTenant("cron:approval-expiry", async () => {
    // EKP-08 d (ORDERED_REVIEW_GATE, default OFF): signatures that were not given in time.
    if (isOrderedReviewGateEnabled()) {
      await grantClock().then((now) => closeLapsedReviews(now, only)).catch((err) => logger.error({ err }, "Closing lapsed ordered reviews failed"));
    }
    // BIL-02: actions on a computer whose process went away while it waited.
    await sweepLapsedProposals().catch((err) => logger.error({ err }, "Closing lapsed computer actions failed"));
    // KOD-07: the text of drafts whose process went away before its timer. Also with the switch off again.
    if (pairingAuthority()) {
      await import("./artifact-review-mount").then(m => m.sweepLeftDrafts()).catch((err) => logger.error({ err }, "Erasing left drafts failed"));
    }
    if (approvalsWait()) {
      await sweepWaitingCards(only).then((done) => { if (done.taken || done.closed || done.failed) logger.info(done, "Waiting approvals looked at"); })
        .catch((err) => logger.error({ err }, "Looking at waiting approvals failed"));
    }
    try {
      await runApprovalExpiryImpl(only);
    } finally {
      // EK4-06 (HOSTED_USAGE_METER, default OFF): the daily sample of stored bytes, after the work that matters.
      await sampleStoredBytes().catch((err) => logger.error({ err }, "Sampling stored bytes failed"));
    }
  });
}

async function runApprovalExpiryImpl(only?: string[]): Promise<void> {
  await closeOverdue(only);
  // After the cards that are over were closed: nobody is reminded of those.
  if (approvalsWait()) {
    await remindOfWaiting({ tenantIds: only }).then((done) => { if (done.sent || done.failed) logger.info(done, "Reminded of waiting approvals"); })
      .catch((err) => logger.error({ err }, "Reminding of waiting approvals failed"));
  }
}

async function closeOverdue(only?: string[]): Promise<void> {
  const now = await grantClock();
  if (!Number.isFinite(now.getTime())) throw new Error("Approval timing unavailable");
  const cutoff = new Date(now.getTime() - APPROVAL_TTL_MS);
  const old = { OR: [{ createdAt: { lte: cutoff } }, { expiresAt: { lte: now } }] };
  const own = { type: OUTSIDE_ASK, expiresAt: { lte: now } } as const; // the end its own program set
  const waits = approvalsWait();
  const due: Prisma.ApprovalWhereInput = waits ? { OR: [{ openEnded: false, ...old }, own] } : old;

  // Freeze time for the sweep. Seek by values, never by offset or by a
  // cursor row that may disappear on deletion. A failed row stays eligible
  // next tick but cannot pin this page or starve later tenants.
  const pageSize = 200;
  let after: { createdAt: Date; id: string } | undefined;
  let scanned = 0;
  let rejected = 0;
  let failed = 0;
  for (;;) {
    const stale = await prisma.approval.findMany({
      where: {
        status: "PENDING",
        ...due,
        ...(only && { run: { pipeline: { company: { tenantId: { in: only } } } } }),
        ...(after && { AND: [{ OR: [
          { createdAt: { gt: after.createdAt } },
          { createdAt: after.createdAt, id: { gt: after.id } },
        ] }] }),
      },
      select: {
        id: true, createdAt: true, expiresAt: true, runId: true, type: true, tenantId: true, metadata: true,
        run: { select: {
          tenantId: true, workspaceId: true,
          pipeline: { select: { company: { select: { id: true, tenantId: true } } } },
        } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: pageSize,
    });
    if (!stale.length) break;
    scanned += stale.length;
    const notices: Array<{ tenantId: string; id: string; to: string | null | undefined }> = [];
    for (const approval of stale) {
      // A card that may wait and was not taken over just now (an error above): the next hour, never closed for its age.
      if (waits && mayWait(approval) && !(approval.type === OUTSIDE_ASK && approval.expiresAt && approval.expiresAt <= now)) continue;
      // BRA-ADAY-7: the sweep above is system-scoped (it spans tenants), but every
      // per-approval write is tenant-scoped work — run it under the approval's own
      // tenant so each unit is RLS-bound and multi-statement units are atomic
      // (tenantTx), instead of autocommit statements with no tenant binding.
      try {
        const { id: companyId, tenantId } = approval.run.pipeline.company;
        if ((approval.tenantId != null && approval.tenantId !== tenantId) ||
            (approval.run.tenantId != null && approval.run.tenantId !== tenantId) ||
            (approval.run.workspaceId != null && approval.run.workspaceId !== companyId)) {
          throw new Error("Inconsistent approval scope");
        }
        const done = await runWithTenant(tenantId, () => expireOne(approval, tenantId, due, now));
        if (done) {
          rejected += 1;
          // The run its copy on the phone waits on ends with the question. Never throws.
          if (isPermissionQuestion(approval)) await runWithTenant(tenantId, () => endQuestions(tenantId, [approval]));
          if (expiryNotificationsEnabled()) notices.push({ tenantId, id: approval.id, to: await askedPerson(approval) });
          // The notice wakes the phones by itself, and `endQuestions` did for a site question: one wake per card.
          else if (!isPermissionQuestion(approval)) await runWithTenant(tenantId, async () => wakeAfterClose(tenantId));
          // Escape denial commits before resume and has a separate audit transaction.
          // Preserve its failure signal without dropping the already committed notice.
          if (approval.type === "SANDBOX_ESCAPE") {
            await runWithTenant(tenantId, () => tenantTx((tx) => logExpired(tx, approval, tenantId, false)));
          }
        }
      } catch (err) {
        // One approval failing must not kill the tick or the summary log.
        failed += 1;
        logger.error({ approvalId: approval.id, runId: approval.runId, err }, "Approval expiry: expiring approval failed");
      }
    }

    // Bound notification memory to one page. Only committed winners notify.
    for (const { tenantId, id, to } of notices) {
      if (to === null) continue;
      const notice: Parameters<typeof notifyUser>[2] = {
        title: "Approval expired",
        body: "The time to respond has passed.",
        localized: { title: "push.expiryTitle", body: "push.expiryBody" },
        data: { kind: "approval", id },
      };
      try {
        await runWithTenant(tenantId, () => to ? notifyUser(to, "approval", notice) : notifyTenantUsers(tenantId, "approval", notice));
      } catch {
        logger.warn({ approvalId: id }, "Approval expiry notification failed");
      }
    }

    if (stale.length < pageSize) break;
    const last = stale[stale.length - 1];
    after = { createdAt: last.createdAt, id: last.id };
  }

  if (!scanned) return;
  if (failed > 0) {
    logger.error({ scanned, rejected, failed }, `approval.expiry.failed count=${failed}`);
  }
  logger.info({ scanned, rejected, failed }, "Approval expiry cron tick");
}

type StaleApproval = {
  id: string;
  runId: string;
  type: ApprovalType;
  tenantId: string | null;
  run: { pipeline: { company: { id: string; tenantId: string } } };
  metadata: unknown;
};

/**
 * Who hears that it lapsed: undefined is the whole team. A site question is one
 * person's matter, so only that person; null (nobody) when it cannot be read.
 */
async function askedPerson(approval: StaleApproval): Promise<string | null | undefined> {
  if (!isPermissionQuestion(approval)) return undefined;
  const { permissionQuestion } = await import("./site-permission-request");
  const question = permissionQuestion(approval);
  return question && question !== "invalid" && question.authority.tenantId === approval.run.pipeline.company.tenantId
    ? question.authority.userId : null;
}

function logExpired(tx: Prisma.TransactionClient, approval: StaleApproval, tenantId: string, runCancelled: boolean) {
  return tx.activityLog.create({
    data: {
      tenantId,
      actor: "system",
      action: "approval.expired",
      resource: "approval",
      resourceId: approval.id,
      details: {
        runId: approval.runId,
        ttlHours: 24,
        type: approval.type,
        // Make the "run untouched, ledger stays OPEN" decision auditable.
        runCancelled,
      },
    },
  });
}

/** Record WHO closed an approval when no user did (decided_by is a FK to users and stays NULL). Same transaction as the claim. */
async function markClosedBy(tx: Prisma.TransactionClient, approval: StaleApproval, tenantId: string, closedBy: string): Promise<void> {
  const prev =
    approval.metadata && typeof approval.metadata === "object" && !Array.isArray(approval.metadata)
      ? (approval.metadata as Record<string, unknown>)
      : {};
  await tx.approval.update({
    where: { id: approval.id, run: { pipeline: { company: { tenantId } } } },
    data: { metadata: { ...prev, closedBy } as Prisma.InputJsonValue },
  });
}

/** Expire one approval under its tenant's context. Returns whether this tick won the claim. */
async function expireOne(approval: StaleApproval, tenantId: string, due: Prisma.ApprovalWhereInput, now: Date): Promise<boolean> {
  const claimOnce = (tx: Prisma.TransactionClient) =>
    // Atomic state transition — only the row that's still PENDING wins.
    // If a human admin decided in the last few seconds, we lose this
    // race cleanly and skip the run.update. The tenant filter is defense in depth.
    tx.approval.updateMany({
      where: {
        ...due, id: approval.id, runId: approval.runId, type: approval.type,
        status: "PENDING", tenantId: approval.tenantId,
        run: {
          pipeline: { company: { id: approval.run.pipeline.company.id, tenantId } },
          AND: [
            { OR: [{ tenantId }, { tenantId: null }] },
            { OR: [{ workspaceId: approval.run.pipeline.company.id }, { workspaceId: null }] },
          ],
        },
      },
      // decidedBy stays NULL: approvals.decided_by is a FOREIGN KEY to users(id), so a "system:*" marker made this
      // write fail on a real database and an expired approval stayed PENDING forever (BRA-250). The system closure is
      // recorded in metadata.closedBy (markClosedBy) and in the approval.expired activity row.
      data: { status: "REJECTED", decidedAt: now },
    });

  if (approval.type !== "SANDBOX_ESCAPE") {
    // Cancel path (and HANDOFF): claim + run cancel + activity log in ONE tenantTx, so a
    // failure after the claim rolls the claim back instead of stranding the run in
    // WAITING_APPROVAL with a REJECTED approval.
    return tenantTx(async (tx) => {
      const claim = await claimOnce(tx);
      if (claim.count !== 1) return false;
      await markClosedBy(tx, approval, tenantId, "system:expiry");
      let runCancelled = false;
      // HANDOFF exception (B6.1): approval REJECTED, run LEFT ALONE, ledger stays OPEN.
      // BRA-P0-02c-3: the cancel goes through transitionRun (CAS on status). With JOB_STATE_DUAL_WRITE off (live) the
      // state graph is skipped, so the status guard MUST be explicit: only a run still WAITING_APPROVAL is cancelled
      // (same pattern as escape-denied.ts); a COMPLETED/FAILED/RUNNING/PAUSED/CANCELLED run keeps its state and its
      // completedAt. Skipped runs are reported in the activity row (runCancelled=false).
      if (approval.type !== "HANDOFF" && !isPermissionQuestion(approval)) {
        const o = await transitionRun(tx, approval.runId, "CANCELLED", {
          tenantId,
          extra: { completedAt: new Date() },
          legacyUnchecked: true,
          onlyIfStatus: ["WAITING_APPROVAL"],
        });
        runCancelled = o.ok;
        if (!o.ok) {
          logger.warn({ approvalId: approval.id, runId: approval.runId, reason: o.reason }, "Approval expiry: run not cancelled");
        }
      }
      await logExpired(tx, approval, tenantId, runCancelled);
      return true;
    });
  }

  const claim = await tenantTx(async (tx) => {
    const c = await claimOnce(tx);
    if (c.count === 1) await markClosedBy(tx, approval, tenantId, "system:expiry");
    return c;
  });
  if (claim.count !== 1) {
    return false;
  }

  if (approval.type === "SANDBOX_ESCAPE") {
    // KARAR-A3 (BRA-P2-02c): an expired escape request = escape denied. The run is NOT
    // cancelled; same logic as a human reject: tell the agent (once per approval) and
    // resume ONLY a run that is really WAITING_APPROVAL with no other open gate.
    try {
      // One tenantTx: the FOR UPDATE inside resumeAfterEscapeDenied now holds its lock
      // for the whole unit (autocommit used to release it immediately).
      const r = await tenantTx((tx) =>
        resumeAfterEscapeDenied(tx, approval.id, approval.runId, tenantId, "system:expiry", approval.metadata),
      );
      if (r.enqueue) {
        try {
          await enqueueRun(approval.runId);
        } catch (err) {
          const reverted = await tenantTx((tx) =>
            revertRunAfterEnqueueFailure(tx, approval.runId, tenantId, r.from),
          ).catch(() => false);
          logger.error({ approvalId: approval.id, runId: approval.runId, reverted, err }, "Approval expiry: re-enqueue after escape denial failed — run put back");
        }
      }
    } catch (err) {
      logger.warn({ approvalId: approval.id, runId: approval.runId, err }, "Approval expiry: escape-denied resume failed (approval already REJECTED)");
    }
  }

  return true;
}

let expiryTimer: NodeJS.Timeout | null = null;

export function initApprovalExpiryCron(): void {
  // Run once on startup (after 5 minutes — gives the API time to settle).
  setTimeout(() => {
    runApprovalExpiry().catch((err) =>
      logger.error({ err }, "Initial approval expiry tick failed"),
    );
  }, 5 * 60_000);

  expiryTimer = setInterval(() => {
    runApprovalExpiry().catch((err) =>
      logger.error({ err }, "Approval expiry tick failed"),
    );
  }, EXPIRY_INTERVAL_MS);

  logger.info("Approval expiry cron initialized (hourly tick, 24h TTL)");
}

export function stopApprovalExpiryCron(): void {
  if (expiryTimer) {
    clearInterval(expiryTimer);
    expiryTimer = null;
  }
}
