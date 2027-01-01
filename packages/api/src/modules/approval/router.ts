import { controlReview, REVIEW_WINDOW_MS, staleControls } from "../external/n8n-approval";
import { isBudgetRefusal } from "../spend-cap/run-budget";
import { recordRunConsent } from "../../services/run-consent";
import { memberCompany } from "../../lib/company-scope";
import { assertCostLimitEnforced } from "../spend-cap/run-cost-consent";
import { auditHandler } from "./audit-export";
import { sessionStamp } from "./decision-session";
import { capturePairingHandle } from "../device-pairing/handle";
import { pairedApproval, pairedAudit, phoneDecision } from "./paired-approval";
import { controlRefused, isActiveRun, queueApprovedRun, requirePinned, sendApprovedControl } from "./control-dispatch";
import { Router } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { LIST_TAKE, capRows } from "../../lib/list-cap";
import { AppError } from "../../middleware/error";
import { enqueueRun } from "../pipeline/runner";
import { handedOn } from "../pipeline/second-read-view";
import { boundTarget } from "../external/webhook";
import { isExactActionApprovalEnabled } from "./exact-action";
import { readPendingAdvice } from "./pending-advisory";
import { transitionRun, isJobStateDualWriteEnabled, currentJobState, type RunTransitionClient, type TransitionOutcome } from "../run/transition";
import { decideResume, isTerminal, toLegacyStatus, type JobState } from "../run/job-state";
import { assertTransitioned, resumeToRunning, AlreadyRunningError, revertRunAfterEnqueueFailure, RUN_NOT_READY } from "../run/resume";
import { HANDOFF_INCOMPLETE, thrownReason } from "../spend-cap/refusal-reason";
import { reopenClaimedHandoff } from "../run/handoff.service";
import { lockRun } from "../run/lock";
import { closeRunResumes, holdRunResumes, RESUME_OPEN } from "../run/resume-job";
import { refuseDuringSignedStep } from "../run/steering";
import { notTheirComputer } from "../run/computer-task";
import { z } from "zod";
import { afterCursorWhere, decodeCursor, encodeCursor, LIST_ORDER, parseLimit } from "../run/list-cursor";
import { APPROVAL_LIST_SELECT } from "./list-select";
import { againIfEnded } from "../../lib/deadlock";
import { presentApprovals } from "./present";
import { changedNow, checkWindow, mayWait, oldLimit, openAgain, openCard, shownNow, takenOver, useUntil } from "./open-ended";
import { approvalsWait } from "./wait-switch";
import { expiryNotificationsEnabled } from "./expiry-notifications";
import { completeOutsideAsk, mayAsk } from "../external/outside-ask";
import { OUTSIDE_ASK, TAKEN_BACK, takenBack } from "../external/outside-ask-text";
import { verifyDecisionClient } from "./decision-client";
import { resumeAfterEscapeDenied } from "./escape-denied";
import { computerOwner, hasGate } from "./open-gate";
import { replyAllowed } from "./spoken-reply";
import { permissionQuestion, withdrawPhoneQuestion } from "./site-permission-request";
import { readOrderedCard, requireOrderedCard } from "./ordered-card";
import { managedDecisionsEnabled, signManagedDecision } from "./managed-decision";
import { rateLimit } from "../../middleware/rateLimit";
import { assertSeat } from "../team-seats/gate";

export const approvalRouter = Router();
approvalRouter.use(capturePairingHandle);
approvalRouter.use(authMiddleware);
approvalRouter.post("/paired/audit-export", auditHandler("download"));
approvalRouter.post("/paired/audit-export/verify", auditHandler("verify"));

// ENT-11 (MANAGED_AGENT_DECISIONS, off): an administrator's signed yes for a coding agent on a managed computer (managed-decision.ts).
approvalRouter.post("/managed/sign", (_req, _res, next) => {
  next(managedDecisionsEnabled() ? undefined : new AppError(404, "Not found"));
}, rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:managed-decision", identify: req => req.auth?.userId }),
requirePermission("approval:decide"), async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    res.set("Cache-Control", "private, no-store").json(await signManagedDecision({ tenantId, userId }, req.body));
  } catch (err) { next(err); }
});

// Separate from tenant-wide list access. Binding proof is request-local.
approvalRouter.get("/:id/recipient", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const scope = await pairedApproval(req, { side: "phone", approvalId: req.params.id }).catch(() => null);
  if (!scope) return void res.status(404).json({ error: "Not found" });
  res.json(scope);
});

// ONY-07: what the server knows about a waiting card before a person decides (pending-advisory.ts). Information only: it is not
// needed to decide and nothing in it is accepted by /decide. Off (404) unless PENDING_ADVISORY_READ is "true".
approvalRouter.get("/:id/advice", (_req, _res, next) => {
  next(process.env.PENDING_ADVISORY_READ === "true" ? undefined : new AppError(404, "Approval advice unavailable"));
}, requirePermission("approval:decide"), async (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const { userId, tenantId } = req.auth!;
    res.json(await readPendingAdvice({ tenantId, userId }, req.params.id));
  } catch (err) {
    next(err);
  }
});

approvalRouter.post("/paired/receipt", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const receipt = await pairedAudit(req).catch(() => null);
  if (!receipt) return void res.status(404).json({ error: "Not found" });
  res.json(receipt);
});

// Never send signed decisions through the legacy parser or resume a run here.
for (const operation of ["review", "decide"] as const) {
  approvalRouter.post("/:id/paired/" + operation, requirePermission("approval:decide"), async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    let budget: unknown;
    const result = await phoneDecision(req, operation).catch(err => { if (isBudgetRefusal(err)) budget = err; return null; });
    if (budget) return next(budget);
    if (!result) return void res.status(404).json({ error: "Not found" });
    if ("error" in result) return void res.status(426).json(result);
    res.json(result);
  });
}

// OTO-02: the paired phone asks to answer a waiting n8n pause or resume with its own key (phone-control.ts). It gets the
// id of the grant it then reviews and signs above. 404 for every refusal: the ordinary answer stays possible.
approvalRouter.post("/:id/paired/control", requirePermission("approval:decide"), async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const { askPhoneControl } = await import("./phone-control");
  const approvalId = await askPhoneControl(req).catch(() => null);
  if (!approvalId) return void res.status(404).json({ error: "Not found" });
  res.json({ approvalId });
});

// OTO-02 (APPROVALS_WAIT): the same for a site question that waits for this phone (site-question-open.ts).
approvalRouter.post("/:id/paired/site", requirePermission("approval:decide"), async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const { askPhoneSite } = await import("./site-question-open");
  const approvalId = await askPhoneSite(req).catch(() => null);
  if (!approvalId) return void res.status(404).json({ error: "Not found" });
  res.json({ approvalId });
});

const APPROVAL_STATUSES = ["PENDING", "APPROVED", "REJECTED", "EXPIRED"] as const;

// GET /api/v1/approvals — list approvals for tenant.
// Geriye uyumlu: parametresiz çağrı eskisi gibi DÜZ DİZİ döner (sayfalama yok).
// BRA-P0-04b: ?limit (1..100) verilirse sayfalanır, sonraki imleç X-Next-Cursor
// başlığında (gövde yine dizi); ?cursor devam eder. ?groupBy=run açıkça istenirse
// gövde { groups: [{ runId, runTitle, approvals }], nextCursor } olur (sayfa
// sınırı bir koşunun grubunu bölebilir; sayfalama onay satırları üzerindedir).
approvalRouter.get("/", async (req, res, next) => {
  try {
    const { status = "PENDING", groupBy, cursor: cursorQ } = req.query;
    if (typeof status !== "string" || !(APPROVAL_STATUSES as readonly string[]).includes(status)) {
      throw new AppError(400, "Invalid status. Use PENDING, APPROVED, REJECTED or EXPIRED.");
    }
    if (groupBy !== undefined && groupBy !== "run") throw new AppError(400, "Invalid groupBy. Use run.");
    const paged = req.query.limit !== undefined || cursorQ !== undefined || groupBy === "run";
    const limit = parseLimit(req.query.limit, 25);
    if (limit === null) throw new AppError(400, "Invalid limit. Use an integer between 1 and 100.");
    const cursor = cursorQ === undefined ? undefined : decodeCursor(cursorQ);
    if (cursor === null) throw new AppError(400, "Invalid cursor.");

    // The cron stores REJECTED for compatibility. Only the EXPIRED view
    // includes system expirations, filtered before pagination in PostgreSQL.
    const expiryView = status === "EXPIRED" && expiryNotificationsEnabled();
    const approvals = await prisma.approval.findMany({
      where: {
        run: { pipeline: { company: memberCompany(req.auth!) } },
        ...(expiryView ? {
          OR: [
            { status: "EXPIRED" as const },
            { status: "REJECTED" as const, decidedBy: null, decidedAt: { not: null },
              metadata: { path: ["closedBy"], equals: "system:expiry" } },
          ],
        } : { status: status as (typeof APPROVAL_STATUSES)[number] }),
        ...(cursor ? { AND: [afterCursorWhere(cursor)] } : {}),
      },
      select: APPROVAL_LIST_SELECT,
      orderBy: LIST_ORDER,
      // Unpaged callers keep the array shape but never load more than the list cap.
      take: paged ? limit + 1 : LIST_TAKE,
    });
    const page = paged ? approvals.slice(0, limit) : capRows(res, approvals);
    const nextCursor = paged && approvals.length > limit ? encodeCursor(page[page.length - 1]) : null;
    const withArtifacts = await presentApprovals(page, req.auth!, { expired: expiryView });

    if (groupBy === "run") {
      const groups = new Map<string, { runId: string; runTitle: string | null; approvals: unknown[] }>();
      for (const ap of withArtifacts) {
        const { run, ...rest } = ap;
        let g = groups.get(ap.runId);
        if (!g) {
          g = { runId: ap.runId, runTitle: run?.pipeline?.name ?? null, approvals: [] };
          groups.set(ap.runId, g);
        }
        g.approvals.push(rest);
      }
      res.json({ groups: [...groups.values()], nextCursor });
      return;
    }
    if (nextCursor) res.setHeader("X-Next-Cursor", nextCursor);
    res.json(withArtifacts);
  } catch (err) { next(err); }
});


/** The queue job could not be created after the run was committed RUNNING (compensated by the caller). */
class EnqueueFailedError extends Error {}

type DecideTx = Parameters<Parameters<typeof tenantTx>[0]>[0];

/** Fresh read of the run's lifecycle state, tenant-scoped (the same scope `transitionRun` reads with). */
export async function readRunState(client: RunTransitionClient, runId: string, tenantId: string) {
  const row = (await client.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } },
    select: { status: true, state: true },
  })) as { status: Parameters<typeof currentJobState>[0]; state: Parameters<typeof currentJobState>[1] } | null;
  return row ? currentJobState(row.status, row.state) : null;
}

/**
 * BRA-P0-02c-3: HANDOFF reject / failed-claim: the run stays FAILED. A run that went on in the meantime (retry, /continue, an
 * approval it waits for now) is not ended by an old offer: nothing is written then, in both modes of the state machine. A lost
 * race is the caller's to surface.
 */
function failRunAfterHandoffDecision(client: RunTransitionClient, runId: string, tenantId: string): Promise<TransitionOutcome> {
  return transitionRun(client, runId, "FAILED", { tenantId, extra: { completedAt: new Date() }, legacyUnchecked: true, onlyIfStatus: ["FAILED"] });
}

/**
 * BRA-P0-02c-3: approval APPROVED (non-HANDOFF) → drive the run back to RUNNING.
 * Returns whether the caller must enqueue (exactly once, after the tx commits).
 *   off  one legacy `status = RUNNING` write, always enqueue (as before).
 *   on   (1) another PENDING gating approval on the run → leave the run in
 *        WAITING_APPROVAL (A approved, B still pending); (2) the state machine
 *        decides: NEEDS_APPROVAL starts (RESUMING→RUNNING), RUNNING/RESUMING is
 *        `already` (no second enqueue), anything else (PAUSED, FAILED, terminal)
 *        is not started — the approval stays decided and the operator resumes a
 *        PAUSED run with /resume (no open approval is left to block it).
 */
export async function driveApprovedRun(
  tx: DecideTx,
  approvalId: string,
  runId: string,
  tenantId: string,
): Promise<{ enqueue: boolean; from: JobState }> {
  if (!isJobStateDualWriteEnabled()) {
    // BRA-227 PR-1a: the legacy write below is unchecked (transitionRun skips the graph while the flag is off), so
    // an approval decided on a run that already ENDED (/stop, completed) used to move it back to RUNNING and
    // enqueue it: a cancelled run came back to life. A finished run is never started by a decision; the decision
    // itself stands (same as the flag-ON path, where decideResume refuses it). A run that FAILED has ended too: its approvals
    // end with it (run/ended-cards.ts). Every other state keeps the legacy behaviour (A/B, PAUSED, already RUNNING) unchanged.
    // teyit #391 r3 Y-1 (mixed flags, EXACT on + DUAL_WRITE off): without this, EVERY decision of a parallel group enqueues a job and
    // two such jobs take each other's rows as "lost": the run stays RUNNING with no carrier. With EXACT on only the LAST decision
    // starts a job (run lock + other-gate check, as in the flag-on path below). EXACT off (live): none of this runs.
    if (isExactActionApprovalEnabled()) {
      await lockRun(tx, runId, tenantId);
      const pendingGate = await hasGate(tx, { runId, id: { not: approvalId }, status: "PENDING", type: { not: "HANDOFF" }, run: { pipeline: { company: { tenantId } } } });
      if (pendingGate) {
        const waiting = await readRunState(tx, runId, tenantId);
        if (!waiting) throw new AppError(404, "Run not found");
        return { enqueue: false, from: waiting };
      }
    }
    const cur = await readRunState(tx, runId, tenantId);
    if (!cur) throw new AppError(404, "Run not found");
    if (isTerminal(cur) || cur === "FAILED") return { enqueue: false, from: cur };
    const r = await resumeToRunning(tx, runId, tenantId, { rejectIfAlreadyRunning: false });
    return { enqueue: true, from: r.from };
  }
  // ADR-0002 (g), BRA-P0-02c-6: serialise concurrent decides on the same run.
  // Under READ COMMITTED, A's and B's transactions each claim their own approval
  // and neither claim is visible to the other until commit, so both would see the
  // other PENDING and leave the run in WAITING_APPROVAL with no open approval.
  // Taking the run's row lock BEFORE the otherGate read makes the second decide
  // wait for the first commit; its (new-statement) read then sees it. Flag-on
  // path only.
  await lockRun(tx, runId, tenantId);
  // tenant scope through the run (approvals.tenant_id is nullable for legacy rows)
  const otherGate = await hasGate(tx, { runId, id: { not: approvalId }, status: "PENDING", type: { not: "HANDOFF" }, run: { pipeline: { company: { tenantId } } } });
  if (otherGate) return { enqueue: false, from: "NEEDS_APPROVAL" };
  const cur = await readRunState(tx, runId, tenantId);
  if (!cur) throw new AppError(404, "Run not found");
  if (decideResume(cur, "approve") !== "start") return { enqueue: false, from: cur };
  const r = await resumeToRunning(tx, runId, tenantId, { rejectIfAlreadyRunning: false });
  return { enqueue: true, from: r.from };
}

/** Approval REJECTED (non-HANDOFF) → run CANCELLED. On: an illegal edge (finished run) leaves the run alone. */
export async function cancelRunAfterReject(tx: DecideTx, runId: string, tenantId: string): Promise<void> {
  const o = await transitionRun(tx, runId, "CANCELLED", { tenantId, extra: { completedAt: new Date() }, legacyUnchecked: true });
  if (!o.ok && o.reason === "illegal_transition") return;
  assertTransitioned(o, { status: 409, message: "Run cannot be cancelled from its current state" });
}

const decideSchema = z.object({
  // ONY-06. Optional proof signed by an enrolled desktop/CLI key of the
  // deciding user. Only its verified result is stamped (decision-client.ts).
  client: z.unknown().optional(),
  controlReview: controlReview.optional(),
  decision: z.enum(["APPROVED", "REJECTED"]),
  // CLI/operator rationale is audit-only. Keep it separate from an INPUT
  // answer so approving with a reason never sends that text to the agent.
  reason: z.string().max(4000).optional(),
  // Optional operator note. For INPUT approvals (agent ask_user), an APPROVED
  // note is required for bounded questions. For SPEND it is audit-only.
  note: z.string().max(4000).optional(),
  // OTO-02: from /open. A yes with it is for the state that was opened.
  window: z.string().min(1).max(400).optional(),
  // EK4-05: the note was given on the question's notification. It may answer a question and approve nothing else.
  reply: z.literal(true).optional(),
});

// EK2-03: what the ordered rules say about a waiting connector card now (ORDERED_RULES_READ with MCP_AUTHORITY_READ, OFF = 404).
approvalRouter.get("/:id/ordered", requirePermission("approval:decide"), async (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  try { res.json(await readOrderedCard(req.auth!, req.params.id)); } catch (err) { next(err); }
});

// OTO-02 (APPROVALS_WAIT, OFF = 404): opens a waiting card: its state read again, and five minutes to say yes to exactly that (open-ended.ts).
approvalRouter.post("/:id/open", requirePermission("approval:decide"), async (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const { shown } = z.strictObject({ shown: z.string().regex(/^[a-f0-9]{64}$/).optional() }).parse(req.body ?? {});
    res.json(await openCard(req.auth!, req.params.id, shown));
  } catch (err) { next(err); }
});

// POST /api/v1/approvals/:id/decide
//
// Race-safe: two admins clicking Approve simultaneously must NOT both
// succeed. We do a tenant-scoped lookup first (404 vs cross-tenant probe)
// then guard the state transition with `updateMany({ where: { status:
// PENDING } })` — Postgres gives that statement a row-level lock, so the
// loser sees `count === 0` and we 409 cleanly. Run-status update + activity
// log are batched in a single $transaction so a partial commit can never
// leave an APPROVED approval pointing at a still-CANCELLED run.
approvalRouter.post("/:id/decide", requirePermission("approval:decide"), async (req, res, next) => {
  try {
    if (req.params.id.startsWith("p16_") || (req.body && typeof req.body === "object" &&
        ("envelope" in req.body || "signature" in req.body || "protocol" in req.body || "confirmed" in req.body || "payload" in req.body))) {
      throw new AppError(400, "Use the paired decision protocol");
    }
    const { decision, note, reason, controlReview: review, client, window, reply } = decideSchema.parse(req.body);
    const auditReason = reason?.trim();

    const approval = await prisma.approval.findUnique({
      where: { id: req.params.id, run: { pipeline: { company: memberCompany(req.auth!) } } },
      include: { run: { include: { pipeline: { include: { company: true } } } } },
    });
    if (!approval || approval.run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Approval not found");
    }
    if (approval.status !== "PENDING") {
      throw new AppError(409, "Approval already decided", undefined, takenBack(approval) ? TAKEN_BACK : undefined);
    }
    if (reply && !replyAllowed(approval, decision, note, reason, review, client)) throw new AppError(400, "Only a question can be answered here");
    // Before every other check of a yes: what changed since the opening is said as such.
    const opened = window !== undefined && decision === "APPROVED" && approval.openEnded === true && approvalsWait()
      ? { window, shown: await shownNow(req.auth!, approval.id) } : null;
    const prevMeta =
      approval.metadata && typeof approval.metadata === "object" && !Array.isArray(approval.metadata)
        ? (approval.metadata as Record<string, unknown>)
        : {};
    const external = approval.type === "EXTERNAL_CONTROL" && decision === "APPROVED";
    if (review && note?.trim()) throw new AppError(400, "Use reason for a control decision");
    if (review && !external) throw controlRefused("Control changed");
    const companyId = approval.run.pipeline.company.id;
    const actor = req.auth!;
    if (external) {
      const conn = typeof prevMeta.connectionId === "string" && await prisma.externalConnection.findFirst({
        where: { id: prevMeta.connectionId, tenantId: actor.tenantId, OR: [{ companyId: null }, { companyId }] },
      });
      if (!conn) throw controlRefused("Connection unavailable");
      // AJS-12: the connection and target the request was verified on, unchanged.
      // A request made before the binding existed carries none: it cannot be verified, so it is asked again.
      if (typeof prevMeta.binding !== "string") throw controlRefused("Control request is out of date; ask the agent again");
      if (!boundTarget(conn, prevMeta)) throw controlRefused("Control target changed");
      await requirePinned(approval, actor, companyId, conn, review);
      // Asked last: a person who may not approve this control is told so, not asked for a reason first.
      // OTO-03: stopping a live execution is destructive; approving it needs a written reason.
      if (prevMeta.action === "STOP" && !auditReason) {
        throw new AppError(400, "A reason is required to stop an execution");
      }
    }
    const boundedInput = approval.type === "INPUT" && typeof prevMeta.questionAgentId === "string";
    if (boundedInput && decision === "APPROVED" && !note?.trim()) {
      throw new AppError(400, "An answer is required for this question");
    }
    // ONY-06 d: a site permission is approved only by the person it is for, on the kind of computer that asked (the phone
    // has its own signed route). Anyone who may decide can refuse it. Nothing of it goes to the agent.
    const siteQuestion = permissionQuestion(approval);
    if (siteQuestion && note?.trim()) throw new AppError(400, "Use reason for a site permission");
    if (siteQuestion && decision === "APPROVED" && (siteQuestion === "invalid" || client === undefined || client === null ||
        siteQuestion.authority.userId !== req.auth!.userId)) {
      throw new AppError(409, "Approve this on the device that was asked");
    }
    // OTO-02: the answer goes to a step that acts on one person's computer, and words of anybody else end its asking for good
    // (computer-proposal.ts, "steered"). Anyone who may decide can refuse it.
    const computerOf = computerOwner(approval);
    if (computerOf !== undefined && decision === "APPROVED" && computerOf !== actor.userId) {
      throw new AppError(409, "Only the person whose computer this is can answer; you can refuse it");
    }
    // EK2-03 (ORDERED_RULES_READ): a connector card the rules refuse now is not approved; it can still be rejected.
    if (decision === "APPROVED") await requireOrderedCard(actor.tenantId, approval);

    // OTO-02: while a Stop holds the company an outside program gets no yes. A Stop after this look closes the ask itself.
    if (approval.type === OUTSIDE_ASK && decision === "APPROVED" && !await mayAsk(req.auth!.tenantId, approval.run.pipeline.companyId)) {
      throw new AppError(409, "Work of this company is stopped; this can only be refused");
    }
    // OTO-02: the budget of the run is asked for inside, so a decision can meet a paid step of the same run and be the side the
    // database ends. Everything in here is written by the transaction itself, so it is made again as if for the first time.
    const once = approvalsWait() ? againIfEnded : <T>(decide: () => Promise<T>) => decide();
    const result = await once(() => tenantTx(async (tx) => {
      // BRA-343: paid reservation measures the use window against PostgreSQL.
      // Take the same clock after acquiring the row, even if the rollout flag
      // changes between decision and consumption. Keep the tenant-scoped CAS.
      const [locked] = await tx.$queryRaw<Array<{ now: Date; expiresAt: Date | null; openEnded?: boolean }>>`
        WITH pending AS MATERIALIZED (
          SELECT a.open_ended, CASE
            WHEN a.open_ended THEN a.expires_at
            WHEN a.expires_at IS NULL AND (a.action_hash IS NOT NULL OR a.nonce IS NOT NULL) THEN NULL
            ELSE LEAST(a.expires_at, a.created_at + interval '24 hours')
          END AS deadline
          FROM approvals a JOIN runs r ON r.id = a.run_id
          JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
          WHERE a.id = ${approval.id} AND a.run_id = ${approval.runId}
            AND c.tenant_id = ${req.auth!.tenantId}
            AND a.action_hash IS NOT DISTINCT FROM ${approval.actionHash ?? null}::text
            AND (a.tenant_id = c.tenant_id OR (a.tenant_id IS NULL AND a.action_hash IS NULL))
            AND a.status = 'PENDING'
          FOR UPDATE OF a
        )
        SELECT clock_timestamp() AS now, deadline AS "expiresAt", open_ended AS "openEnded" FROM pending
      `;
      if (!locked) return { won: false as const, notReady: false, enqueue: false, from: "NEEDS_APPROVAL" as JobState };
      // ENT-10: two pinned controls of one run decided at the same moment go one after the other, before either is
      // claimed: the second then finds the run already resumed by the first instead of losing a race for it (409).
      // Approval first, then run: the order of /stop and of every other path that takes both.
      if (review || opened) await lockRun(tx, approval.runId, req.auth!.tenantId);
      const { now: decidedAt, expiresAt } = locked;
      const waits = locked.openEnded === true;
      if (!(decidedAt instanceof Date) || !Number.isFinite(decidedAt.getTime()) ||
          (!(waits && expiresAt === null) && (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())))) {
        throw new AppError(503, "Approval timing unavailable");
      }
      // OTO-02: a card from before the switch, not taken over by the sweep yet: its old end stops a yes, never a no.
      const lateNo = !waits && decision === "REJECTED" && approvalsWait() && approval.type !== OUTSIDE_ASK && mayWait(approval);
      if (waits) {
        // OTO-02: only the date its own program set ends it. Any other date is the signing time of a phone and says nothing about this answer.
        if (approval.type === OUTSIDE_ASK) {
          if (expiresAt && expiresAt <= decidedAt) throw new AppError(409, "Approval expired");
        } else if (siteQuestion && decision === "APPROVED") {
          // A yes is for the last opening (site-question-open.ts) and is used within it: its end stays on the row.
          if (!expiresAt || expiresAt <= decidedAt) throw approvalsWait() ? openAgain() : new AppError(409, "Approval expired");
        } else if (expiresAt) {
          await tx.approval.updateMany({ where: { id: approval.id, status: "PENDING", run: { pipeline: { company: { tenantId: req.auth!.tenantId } } } }, data: { expiresAt: null } });
        }
        if (opened) await checkWindow(tx, req.auth!, approval.id, opened.window, opened.shown, decidedAt);
        // An answer to a question (INPUT) is not a signature: it needs no window and is never late while the card waits.
        else if (decision === "APPROVED" && !(approval.type === "INPUT" && approvalsWait()) && oldLimit(approval) <= decidedAt.getTime()) {
          throw approvalsWait() ? openAgain() : new AppError(409, "Approval expired");
        }
      } else if (lateNo && expiresAt! <= decidedAt) {
        // The database keeps the old end too, so the card is taken over here as the sweep would do it.
        await tx.approval.updateMany({
          where: { id: approval.id, status: "PENDING", openEnded: false, run: { pipeline: { company: { tenantId: req.auth!.tenantId } } } },
          data: takenOver(approval),
        });
      } else if (expiresAt! <= decidedAt) throw approval.type === "EXTERNAL_CONTROL" ? controlRefused("Approval expired") : new AppError(409, "Approval expired");
      // A supplied proof must verify: never fall back to an unstamped decision.
      const supplied = client !== undefined && client !== null;
      const stamp = supplied ? await verifyDecisionClient(tx, req.auth!,
        { id: approval.id, actionHash: approval.actionHash ?? null }, decision, client, decidedAt.getTime()) : null;
      if (supplied && !stamp) throw new AppError(409, "Decision client not verified");
      if (siteQuestion && siteQuestion !== "invalid" && decision === "APPROVED" && stamp?.channel !== siteQuestion.choice.surface) {
        throw new AppError(409, "Approve this on the device that was asked");
      }
      // EK4-04 (TEAM_SEATS): a yes to a takeover starts work, as /runs/:id/continue does. Asked under the lock and before anything
      // is decided: the card stays open for somebody with a seat. A no, and every other card, needs none.
      if (approval.type === "HANDOFF" && decision === "APPROVED") await assertSeat(actor.tenantId, actor.userId, tx);

      // ONY-13: without a proof, what the server knows of the session. Shown as not signed, never a reason to allow anything.
      const seen = stamp ? {} : await sessionStamp(tx, req);

      // Atomic state transition — only the row that's still PENDING wins.
      const claim = await tx.approval.updateMany({
        where: { id: approval.id, status: "PENDING",
          ...(review ? { consumedAt: null, ...(waits ? {} : { expiresAt: { gt: decidedAt } }) } : {}),
          ...(external ? { type: approval.type, runId: approval.runId, metadata: { equals: prevMeta as import("@prisma/client").Prisma.InputJsonObject } } : {}),
          run: {
            ...(review ? { OR: [
              { status: "WAITING_APPROVAL" as const, OR: [{ state: null }, { state: "NEEDS_APPROVAL" as const }] },
              // ENT-10 d: with both flags off the first of two parallel approvals has already resumed the run. Only then:
              // a lone request decided before its run is parked is still refused, it would leave the run without a job.
              ...(isJobStateDualWriteEnabled() || isExactActionApprovalEnabled() ? [] : [{ status: "RUNNING" as const,
                approvals: { some: { id: { not: approval.id }, status: "APPROVED" as const, type: { not: "HANDOFF" as const },
                  // Decided while this request was open: an older approval of the run is not a parallel one. Both times are
                  // the database clock's (a pinned request always has a deadline, one window after it was made).
                  decidedAt: { gte: approval.expiresAt && !waits ? new Date(approval.expiresAt.getTime() - REVIEW_WINDOW_MS) : approval.createdAt } } } }]),
            ] } : {}),
            pipeline: { company: { ...memberCompany(req.auth!), ...(review ? { id: companyId } : {}) } },
          },
        },
        data: {
          status: decision,
          decidedBy: req.auth!.userId,
          decidedAt,
          ...(waits && decision === "APPROVED" ? useUntil(approval, decidedAt) : {}),
          ...(stamp ? { decidedChannel: stamp.channel, decidedClientId: stamp.clientId } : seen),
        },
      });

      if (claim.count !== 1) {
        // Lost the race — another admin decided this approval first. Or a pinned control came before its run was parked:
        // the run is locked here, so a still active one is told apart from an expired request.
        const run = review ? await tx.run.findFirst({
          where: { id: approval.runId, pipeline: { company: { tenantId: req.auth!.tenantId } } }, select: { status: true },
        }) : null;
        return { won: false as const, notReady: run?.status === "RUNNING", enqueue: false, from: "NEEDS_APPROVAL" as JobState };
      }

      // We won — drive the run to its post-approval state.
      //
      // HANDOFF is the exception (E3/T5 — B4b/B4d): the approved thing is a
      // devir PROPOSAL, not the run itself.
      //   • APPROVED → do NOT flip to RUNNING here. The claim must succeed
      //     FIRST (outside this tx, network I/O); only then does the run go
      //     RUNNING + enqueue. A premature RUNNING would re-run the dead
      //     provider if the claim fails.
      //   • REJECTED → the run stays FAILED (NOT CANCELLED — we're rejecting
      //     the takeover suggestion, not the run); the ledger is CANCELLED
      //     below. Manual handoff can still be re-triggered on a FAILED run.
      const tenantId = req.auth!.tenantId;
      let enqueue = false;
      let from: JobState = "NEEDS_APPROVAL";
      if (approval.type === "HANDOFF") {
        if (decision === "REJECTED") {
          const o = await failRunAfterHandoffDecision(tx, approval.runId, tenantId);
          if (o.ok || o.reason !== "illegal_transition") {
            assertTransitioned(o, { status: 409, message: "Run cannot be failed from its current state" });
          }
        }
        // APPROVED: leave the run as-is; the post-tx claim block drives it. A run that is ALREADY CANCELLED when this decision
        // commits is not taken over: the claim above rolls back with this error and the proposal stays PENDING until it
        // expires (BRA-227 PR-1b(b), DÜŞÜK-1). A /stop is
        // ordered against this transaction, not against resumeToRunning below.
        if (decision === "APPROVED") {
          const cur = (await tx.run.findFirst({
            where: { id: approval.runId, pipeline: { company: { tenantId } } },
            select: { status: true },
          })) as { status: string } | null;
          if (cur?.status === "CANCELLED") {
            throw new AppError(409, "Run was stopped; the takeover was not started");
          }
        }
      } else if (siteQuestion) {
        // Neither answer starts or cancels the run (ONY-06 d); the question never held it (open-gate.ts).
      } else if (approval.type === OUTSIDE_ASK && decision === "APPROVED") {
        // OTO-02: a yes to an outside program ends the record of its ask. No job, no agent; a no goes the way of every no.
        await completeOutsideAsk(tx, approval, tenantId, companyId);
      } else if (decision === "APPROVED") {
        ({ enqueue, from } = await driveApprovedRun(tx, approval.id, approval.runId, tenantId));
        // The parallel approval that resumed the run also queues its job (after its own control was sent): a second n8n
        // control never adds another. If that queueing fails the run goes back to WAITING_APPROVAL for a manual /resume.
        if (review && toLegacyStatus(from) === "RUNNING") enqueue = false;
        // A decision on a waiting run is not a restart; the log below marks the same case.
        if (enqueue) await recordRunConsent(tx, { tenantId, runId: approval.runId }, req.auth!.userId, isActiveRun(from));
      } else if (approval.type === "SANDBOX_ESCAPE") {
        // BRA-P2-02c: a denied escape rejects the APPROVAL, not the run (never
        // cancelled/failed). The agent is told via SteeringMessage(INPUT); the run is
        // resumed ONLY if it is really WAITING_APPROVAL and no other gate is pending —
        // a terminal or paused run is never moved (both JOB_STATE_DUAL_WRITE modes).
        ({ enqueue, from } = await resumeAfterEscapeDenied(tx, approval.id, approval.runId, tenantId, req.auth!.userId, approval.metadata));
      } else {
        await cancelRunAfterReject(tx, approval.runId, tenantId);
      }

      const restarted = enqueue && decision === "APPROVED" && !isActiveRun(from);
      await tx.activityLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          actor: req.auth!.userId,
          action: `approval.${decision.toLowerCase()}`,
          resource: "approval",
          resourceId: approval.id,
          details: {
            runId: approval.runId,
            amountUsd: approval.amountUsd,
            // ENT-10 d: read by the control spend (n8n-approval.ts).
            ...(restarted ? { restartedInactiveRun: true, staleControls: await staleControls(tx, tenantId, approval.runId) } : {}),
            ...(auditReason ? { reason: auditReason } : {}),
            // ENT-10: committed with the decision, closed when the job is queued (run/resume-job.ts).
            ...(enqueue ? { resume: RESUME_OPEN } : {}),
          },
        },
      });

      // Operator note: persist on the approval (audit) and, for an APPROVED
      // INPUT (ask_user answer), queue it as a SteeringMessage so the agent
      // loop injects the answer when the run resumes.
      if (note && note.trim()) {
        await tx.approval.update({
          where: { id: approval.id, run: { pipeline: { company: memberCompany(req.auth!) } } },
          data: { metadata: { ...prevMeta, note: note.trim() } as any },
        });
        // A bounded hierarchical question is answered via its own resumed
        // step, even if the rollout flag changes while waiting for the user.
        const stepAnswer = boundedInput && typeof prevMeta.runStepId === "string";
        if (approval.type === "INPUT" && decision === "APPROVED" && !stepAnswer) {
          // The run row is locked by the transition above. A refusal rolls the whole decision back.
          await refuseDuringSignedStep(tx, tenantId, approval.runId, true);
          await tx.steeringMessage.create({
            data: {
              runId: approval.runId,
              kind: "INPUT",
              content: note.trim().slice(0, 4000),
              createdBy: req.auth!.userId,
            },
          });
        }
      }

      return { won: true as const, enqueue, from };
    }));

    if (!result.won) {
      // Lost the claim. A human admin who decided leaves decided_by set; /stop and the expiry cron close an approval with
      // decided_by NULL (it is a FK to users), so those must not be reported as "another admin" (BRA-227 PR-1b(b), -5).
      let closedBySystem = false;
      let expired = false;
      let back = false;
      try {
        const now = await prisma.approval.findFirst({
          where: { id: approval.id, run: { pipeline: { company: memberCompany(req.auth!) } } },
          select: { decidedBy: true, status: true, type: true, metadata: true },
        });
        back = !!now && takenBack(now);
        // The database suppresses late claims even between hourly sweeps.
        expired = now?.status === "PENDING";
        closedBySystem = !!now && now.decidedBy === null;
      } catch { /* the text is cosmetic: keep the status code and the old wording */ }
      // OTO-02: written anew between the read and the lock: it is still open.
      if (expired && approval.openEnded && approvalsWait()) throw changedNow();
      if (expired && result.notReady) throw new AppError(409, "The run is not waiting for this yet; try again", undefined, RUN_NOT_READY);
      if (expired) throw approval.type === "EXTERNAL_CONTROL" ? controlRefused("Approval expired") : new AppError(409, "Approval expired");
      throw new AppError(409, closedBySystem
        ? "Approval was closed by the system (the run was stopped or the approval expired)"
        : "Approval was just decided by another admin", undefined, back ? TAKEN_BACK : undefined);
    }

    // Refused here: the copy that waits on the phone must not be answered any more.
    if (siteQuestion && siteQuestion !== "invalid") await withdrawPhoneQuestion(siteQuestion);

    // EXTERNAL_CONTROL: the approved decision is a control command on a connected automation. It is sent now, OUTSIDE
    // the transaction, and its outcome goes to the agent (control-dispatch.ts). A failure does NOT block the resume.
    // OTO-02: a grant that waits on the phone for this control ends with this answer.
    if (approval.type === "EXTERNAL_CONTROL" && process.env.PAIRED_PHONE_DECISIONS === "true") {
      await (await import("./phone-control")).withdrawPhoneControl(approval.tenantId ?? req.auth!.tenantId, approval.id);
    }
    if (decision === "APPROVED" && approval.type === "EXTERNAL_CONTROL") {
      await sendApprovedControl({ approval, actor, companyId, review, from: result.from });
    }

    // HANDOFF decision (E3/T5 — B4b/B4d), OUTSIDE the transaction (claim does
    // network-free DB work but stays out of the approval tx so a claim failure
    // can't roll back the recorded decision).
    if (approval.type === "HANDOFF") {
      const meta =
        approval.metadata && typeof approval.metadata === "object" && !Array.isArray(approval.metadata)
          ? (approval.metadata as Record<string, unknown>)
          : {};
      const handoffId = typeof meta.handoffId === "string" ? meta.handoffId : "";
      const { logger } = await import("../../lib/logger");

      if (decision === "REJECTED") {
        // B4d: run already set FAILED in the tx; cancel the ledger so it isn't
        // claimable. Best-effort — the run FAILED state is the source of truth.
        if (handoffId) {
          await prisma.handoffLedger
            .updateMany({ where: { id: handoffId, status: "OPEN", tenantId: req.auth!.tenantId, runId: approval.runId }, data: { status: "CANCELLED", completedAt: new Date() } })
            .catch((err) =>
              logger.warn({ handoffId, err }, "HANDOFF reject: ledger cancel failed (non-fatal)"),
            );
        }
        return res.json({ success: true, decision });
      }

      // APPROVED — B4b: claim FIRST, then RUNNING + enqueue. On claim failure
      // CANCEL the takeover: run stays FAILED, ledger stays OPEN (re-claimable
      // from web/CLI with a different target), a note goes on the approval, and
      // NO job is enqueued.
      const suggestedProvider = typeof meta.suggestedProvider === "string" ? meta.suggestedProvider : "";
      const suggestedModel = typeof meta.suggestedModel === "string" ? meta.suggestedModel : "";
      const { claimHandoff, HandoffClaimError } = await import("../run/handoff.service");
      const { PROVIDER_DEFAULT_MODELS } = await import("../../services/ai-client");

      const tenantId = req.auth!.tenantId;
      try {
        if (!handoffId || !suggestedProvider) {
          throw new Error("handoff approval is missing handoffId/suggestedProvider metadata");
        }
        // KOD-02: a takeover would bring the run back to its owner's computer.
        if (notTheirComputer(approval.run, req.auth!.userId)) throw new Error("only its owner can start a run for a computer again");
        await assertCostLimitEnforced(tenantId, approval.runId, { provider: suggestedProvider }); // MAL-02: as /runs/:id/continue
        const claimed = await claimHandoff({
          handoffId,
          provider: suggestedProvider as any,
          model: suggestedModel || PROVIDER_DEFAULT_MODELS[suggestedProvider as keyof typeof PROVIDER_DEFAULT_MODELS] || suggestedProvider,
          claimedBy: req.auth!.userId,
        });
        // Claim won — NOW drive the run (RESUMING then RUNNING with dual write on)
        // and enqueue. On: a run already RUNNING/RESUMING is "already" (claimed,
        // no second enqueue); a run that cannot start (finished meanwhile, lost
        // CAS) gives the ledger back, with our own claim token only (02c-3).
        let alreadyRunning = false;
        let started: Awaited<ReturnType<typeof resumeToRunning>> = { from: "FAILED" };
        try {
          started = await tenantTx(async (tx) => {
            const resumed = await resumeToRunning(tx, approval.runId, tenantId, { rejectIfAlreadyRunning: isJobStateDualWriteEnabled() });
            await handedOn(tx, { id: approval.runId, tenantId }, req.auth!.userId, resumed.from); // KOD-10
            await holdRunResumes(tx, approval.runId, tenantId);
            // ENT-10 d: same mark as an approval that restarts the run (read by n8n-approval.ts).
            if (!isActiveRun(resumed.from)) {
              await tx.activityLog.create({ data: { tenantId, actor: req.auth!.userId, action: "approval.takeover_started",
                resource: "approval", resourceId: approval.id, details: { runId: approval.runId, restartedInactiveRun: true,
                  staleControls: await staleControls(tx, tenantId, approval.runId) } } });
            }
            await recordRunConsent(tx, { tenantId, runId: approval.runId }, req.auth!.userId);
            return resumed;
          });
        } catch (e) {
          if (e instanceof AlreadyRunningError) {
            alreadyRunning = true;
          } else {
            if (claimed?.claimedAt instanceof Date) {
              await reopenClaimedHandoff(claimed.id, claimed.claimedAt).catch((re) =>
                logger.warn({ handoffId, err: re }, "HANDOFF approve: ledger reopen failed (non-fatal)"));
            }
            throw e;
          }
        }
        if (!alreadyRunning) {
          try {
            await enqueueRun(approval.runId);
            await closeRunResumes(approval.runId, tenantId);
          } catch (enqueueErr) {
            // The run is committed RUNNING and the ledger CLAIMED but no job exists:
            // put the run back where this decision found it (only while it is still
            // RUNNING) and, ONLY then, give the ledger back by our own claim token.
            const reverted = await tenantTx((tx) =>
              revertRunAfterEnqueueFailure(tx, approval.runId, tenantId, started.from, started.cleared),
            ).catch(() => false);
            if (reverted && claimed?.claimedAt instanceof Date) {
              await reopenClaimedHandoff(claimed.id, claimed.claimedAt).catch((re) =>
                logger.warn({ handoffId, err: re }, "HANDOFF approve: ledger reopen after enqueue failure failed"));
            }
            throw new EnqueueFailedError((enqueueErr as Error).message);
          }
        }
      } catch (err) {
        const reason = err instanceof HandoffClaimError ? err.message : (err as Error).message;
        logger.warn(
          { runId: approval.runId, handoffId, err: reason },
          "HANDOFF approve: claim failed — run stays FAILED, ledger stays OPEN, no enqueue (B4b)",
        );
        // Run stays FAILED (it was never flipped to RUNNING for HANDOFF). With
        // dual write on, a working run is never failed here (02c-3).
        // (An enqueue failure was already compensated above; never fail the run again.)
        if (!(err instanceof EnqueueFailedError)) {
          await failRunAfterHandoffDecision(prisma, approval.runId, tenantId)
            .catch(() => { /* already FAILED */ });
        }
        // Note the failure on the approval for the operator.
        const prevMeta = { ...meta };
        await prisma.approval
          .update({ where: { id: approval.id, run: { pipeline: { company: { tenantId } } } }, data: { metadata: { ...prevMeta, claimError: reason } as any } })
          .catch(() => { /* audit best-effort */ });
        // The decision stands and the takeover did not complete: a code for the clients, and the reason when it is one of ours.
        return res.json({ success: true, decision, claimFailed: true, error: reason, code: HANDOFF_INCOMPLETE,
          errorReason: thrownReason(err) ?? { code: HANDOFF_INCOMPLETE, params: {} } });
      }

      return res.json({ success: true, decision });
    }

    // On APPROVED, the run is now back to RUNNING but no BullMQ worker is
    // listening — re-enqueue so the runner picks the resume cursor. The
    // current runner replays from step group 0; per-step idempotency keys
    // keep most external side effects safe. (REJECTED leaves the run as
    // CANCELLED — no enqueue needed.) HANDOFF handled its own enqueue above.
    if ((decision === "APPROVED" || approval.type === "SANDBOX_ESCAPE") && result.enqueue) {
      await queueApprovedRun(approval.runId, approval.id, req.auth!.tenantId, result.from);
    }

    res.json({ success: true, decision });
  } catch (err) { next(err); }
});
