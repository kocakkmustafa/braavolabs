import { controlReview, matchesN8n, REVIEW_WINDOW_MS, reviewFor, spendControl, staleControls } from "../external/n8n-approval";
import { recordRunConsent } from "../../services/run-consent";
import { memberCompany } from "../../lib/company-scope";
import { logger as taskLogger } from "../../lib/logger";
import { auditHandler } from "./audit-export";
import { capturePairingHandle } from "../device-pairing/handle";
import { pairedApproval, pairedAudit, phoneDecision } from "./paired-approval";
import { Router } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { LIST_TAKE, capRows } from "../../lib/list-cap";
import { AppError } from "../../middleware/error";
import { enqueueRun } from "../pipeline/runner";
import { controlFailureOf, runControlAction } from "../external/control";
import { needsPinnedApproval } from "../external/adapters/types";
import { boundTarget, companyScope } from "../external/webhook";
import { isExactActionApprovalEnabled } from "./exact-action";
import { readPendingAdvice } from "./pending-advisory";
import { transitionRun, isJobStateDualWriteEnabled, currentJobState, type RunTransitionClient, type TransitionOutcome } from "../run/transition";
import { decideResume, isTerminal, toLegacyStatus, type JobState } from "../run/job-state";
import { assertTransitioned, resumeToRunning, AlreadyRunningError, revertRunAfterEnqueueFailure, RUN_NOT_READY } from "../run/resume";
import { reopenClaimedHandoff } from "../run/handoff.service";
import { lockRun } from "../run/lock";
import { closeResume, closeRunResumes, enqueueResume, holdRunResumes, QueueTimeoutError, RESUME_OPEN } from "../run/resume-job";
import { refuseDuringSignedStep } from "../run/steering";
import { notTheirComputer } from "../run/computer-task";
import { z } from "zod";
import { afterCursorWhere, decodeCursor, encodeCursor, LIST_ORDER, parseLimit } from "../run/list-cursor";
import { toPublicCompany } from "../company/redact";
import { APPROVAL_LIST_SELECT, projectApprovalRow, withEscapeDisplay } from "./list-select";
import { expiryNotificationsEnabled } from "./expiry-notifications";
import { withApprovalDetails } from "./details";
import { verifyDecisionClient } from "./decision-client";
import { resumeAfterEscapeDenied } from "./escape-denied";
import { hasGate } from "./open-gate";
import { permissionQuestion, withdrawPhoneQuestion } from "./site-permission-request";
import { readOrderedCard, requireOrderedCard } from "./ordered-card";
import {
  type ApprovalArtifact,
  extractArtifactFromInput,
  artifactFromDraft,
} from "./artifact";

export const approvalRouter = Router();
approvalRouter.use(capturePairingHandle);
approvalRouter.use(authMiddleware);
approvalRouter.post("/paired/audit-export", auditHandler("download"));
approvalRouter.post("/paired/audit-export/verify", auditHandler("verify"));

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
  approvalRouter.post("/:id/paired/" + operation, requirePermission("approval:decide"), async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const result = await phoneDecision(req, operation).catch(() => null);
    if (!result) return void res.status(404).json({ error: "Not found" });
    if ("error" in result) return void res.status(426).json(result);
    res.json(result);
  });
}

/**
 * Feature D5: attach the reviewable draft/content artifact to each approval so
 * the queue card can show the actual work product (email subject+body, post
 * text) instead of a one-line description. Spend-only approvals (ad_spend) get
 * `artifact: null` and render exactly as before.
 *
 * Resolution order, cheapest first:
 *   1. The pending tool input (`metadata.input`) — the content the agent is
 *      asking to act on, already tenant-scoped via the approval lookup.
 *   2. The `drafts` table — if the run that owns this approval produced drafts,
 *      surface the most recent one (tenant-scoped through the run's company).
 */
async function attachArtifacts<T extends { id: string; runId: string; metadata: unknown }>(
  approvals: T[],
): Promise<Array<T & { artifact: ApprovalArtifact | null }>> {
  // First pass: try the tool input — no extra query needed.
  const out = approvals.map((a) => {
    const meta =
      a.metadata && typeof a.metadata === "object" && !Array.isArray(a.metadata)
        ? (a.metadata as Record<string, unknown>)
        : {};
    const artifact = extractArtifactFromInput(meta.input);
    return { approval: a, artifact, runId: a.runId };
  });

  // Second pass: for approvals with no inline content, look up a draft created
  // in the same run's company. Batched by company so N approvals = ≤1 query
  // per distinct company, never one-per-approval.
  const needsDraft = out.filter((o) => !o.artifact);
  if (needsDraft.length > 0) {
    const runIds = [...new Set(needsDraft.map((o) => o.runId))];
    const runs = await prisma.run.findMany({
      where: { id: { in: runIds } },
      select: { id: true, pipeline: { select: { companyId: true } }, createdAt: true },
    });
    const runToCompany = new Map(runs.map((r) => [r.id, r.pipeline.companyId]));

    // The lookup depends only on the company, so it runs once per distinct company
    // (approvals of the same company share the answer); each query is its own
    // RLS-bound transaction, so one per approval was an N+1 on the connection pool.
    const draftByCompany = new Map<string, Promise<Parameters<typeof artifactFromDraft>[0] | null>>();
    for (const o of needsDraft) {
      const companyId = runToCompany.get(o.runId);
      if (!companyId) continue;
      // Most recent pending/approved draft for this company is the best guess at
      // "the content this approval is about". Tenant isolation holds because the
      // company was reached only through this tenant's run.
      let pending = draftByCompany.get(companyId);
      if (!pending) {
        pending = prisma.draft.findFirst({
          where: { companyId, status: { in: ["PENDING", "APPROVED"] } },
          orderBy: { createdAt: "desc" },
          select: { type: true, title: true, channel: true, content: true },
        });
        draftByCompany.set(companyId, pending);
      }
      const draft = await pending;
      if (draft) o.artifact = artifactFromDraft(draft);
    }
  }

  return out.map((o) => ({ ...o.approval, artifact: o.artifact }));
}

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
    // BRA-SEC-01: strip Company.config secrets (webhookSecret etc.) from the nested company.
    const safe = page.map((ap) => ({
      ...ap,
      ...(ap.type === "EXTERNAL_CONTROL" && ap.status === "PENDING" && reviewFor(ap, req.auth!.userId)
        ? { controlReview: reviewFor(ap, req.auth!.userId) } : {}),
      ...(expiryView ? { status: "EXPIRED" as const } : {}),
      run: ap.run && {
        ...ap.run,
        pipeline: ap.run.pipeline && { ...ap.run.pipeline, company: toPublicCompany(ap.run.pipeline.company) },
      },
    }));
    // artifact ham metadata'dan çıkarılır, sonra metadata yalnız toolName'e indirilir (BRA-P0-04h).
    const withArtifacts = (await attachArtifacts(safe)).map(withApprovalDetails).map(withEscapeDisplay).map(projectApprovalRow);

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
async function readRunState(client: RunTransitionClient, runId: string, tenantId: string) {
  const row = (await client.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } },
    select: { status: true, state: true },
  })) as { status: Parameters<typeof currentJobState>[0]; state: Parameters<typeof currentJobState>[1] } | null;
  return row ? currentJobState(row.status, row.state) : null;
}

/**
 * BRA-P0-02c-3: HANDOFF reject / failed-claim → run FAILED. Off: the legacy
 * unconditional-status write (CAS only). On: a run that is RUNNING/RESUMING is
 * working (e.g. an operator /continue took over) and must NOT be failed by a
 * stale decide — returns null (nothing written). Illegal edges (COMPLETED …)
 * are left alone by the callers; a lost race is theirs to surface.
 */
async function failRunAfterHandoffDecision(
  client: RunTransitionClient,
  runId: string,
  tenantId: string,
): Promise<TransitionOutcome | null> {
  if (isJobStateDualWriteEnabled()) {
    const cur = await readRunState(client, runId, tenantId);
    if (cur === "RUNNING" || cur === "RESUMING") return null;
  }
  return transitionRun(client, runId, "FAILED", { tenantId, extra: { completedAt: new Date() }, legacyUnchecked: true });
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
    // itself stands (same as the flag-ON path, where decideResume refuses it). Every other state keeps the legacy
    // behaviour (A/B, PAUSED, FAILED, already RUNNING) unchanged.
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
    if (isTerminal(cur)) return { enqueue: false, from: cur };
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

/** The run was working or waiting for a human, not paused, failed or finished. */
const isActiveRun = (s: JobState) => ["RUNNING", "WAITING_APPROVAL"].includes(toLegacyStatus(s));

/** Approval REJECTED (non-HANDOFF) → run CANCELLED. On: an illegal edge (finished run) leaves the run alone. */
async function cancelRunAfterReject(tx: DecideTx, runId: string, tenantId: string): Promise<void> {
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
});

// EK2-03: what the ordered rules say about a waiting connector card now (ORDERED_RULES_READ with MCP_AUTHORITY_READ, OFF = 404).
approvalRouter.get("/:id/ordered", requirePermission("approval:decide"), async (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  try { res.json(await readOrderedCard(req.auth!, req.params.id)); } catch (err) { next(err); }
});

/** 409 on deciding a control that nobody else decided: it expired, changed or is not this person's to approve. The code, not the text, tells the clients. */
const controlRefused = (message: string) => new AppError(409, message, undefined, "CONTROL_REFUSED");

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
    const { decision, note, reason, controlReview: review, client } = decideSchema.parse(req.body);
    const auditReason = reason?.trim();

    const approval = await prisma.approval.findUnique({
      where: { id: req.params.id, run: { pipeline: { company: memberCompany(req.auth!) } } },
      include: { run: { include: { pipeline: { include: { company: true } } } } },
    });
    if (!approval || approval.run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Approval not found");
    }
    if (approval.status !== "PENDING") {
      throw new AppError(409, "Approval already decided");
    }
    const prevMeta =
      approval.metadata && typeof approval.metadata === "object" && !Array.isArray(approval.metadata)
        ? (approval.metadata as Record<string, unknown>)
        : {};
    const external = approval.type === "EXTERNAL_CONTROL" && decision === "APPROVED";
    if (review && note?.trim()) throw new AppError(400, "Use reason for a control decision");
    if (review && !external) throw controlRefused("Control changed");
    const companyId = approval.run.pipeline.company.id;
    const actor = req.auth!;
    const checkControl = async (conn: import("@prisma/client").ExternalConnection) => {
      if (!needsPinnedApproval(conn.platform, String(prevMeta.action)) && !prevMeta.n8n && !review) return;
      if (approval.tenantId !== actor.tenantId || !["ADMIN", "OWNER"].includes(actor.role) ||
          !await matchesN8n(approval, actor, companyId, conn, review)) {
        throw controlRefused(`Fresh ${conn.platform === "MAKE" ? "Make" : "n8n"} approval required`);
      }
    };
    if (external) {
      const conn = typeof prevMeta.connectionId === "string" && await prisma.externalConnection.findFirst({
        where: { id: prevMeta.connectionId, tenantId: actor.tenantId, OR: [{ companyId: null }, { companyId }] },
      });
      if (!conn) throw controlRefused("Connection unavailable");
      // AJS-12: the connection and target the request was verified on, unchanged.
      // A request made before the binding existed carries none: it cannot be verified, so it is asked again.
      if (typeof prevMeta.binding !== "string") throw controlRefused("Control request is out of date; ask the agent again");
      if (!boundTarget(conn, prevMeta)) throw controlRefused("Control target changed");
      await checkControl(conn);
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
    // EK2-03 (ORDERED_RULES_READ): a connector card the rules refuse now is not approved; it can still be rejected.
    if (decision === "APPROVED") await requireOrderedCard(actor.tenantId, approval);

    const result = await tenantTx(async (tx) => {
      // BRA-343: paid reservation measures the use window against PostgreSQL.
      // Take the same clock after acquiring the row, even if the rollout flag
      // changes between decision and consumption. Keep the tenant-scoped CAS.
      const [locked] = await tx.$queryRaw<Array<{ now: Date; expiresAt: Date | null }>>`
        WITH pending AS MATERIALIZED (
          SELECT CASE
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
        SELECT clock_timestamp() AS now, deadline AS "expiresAt" FROM pending
      `;
      if (!locked) return { won: false as const, notReady: false, enqueue: false, from: "NEEDS_APPROVAL" as JobState };
      // ENT-10: two pinned controls of one run decided at the same moment go one after the other, before either is
      // claimed: the second then finds the run already resumed by the first instead of losing a race for it (409).
      // Approval first, then run: the order of /stop and of every other path that takes both.
      if (review) await lockRun(tx, approval.runId, req.auth!.tenantId);
      const { now: decidedAt, expiresAt } = locked;
      if (!(decidedAt instanceof Date) || !Number.isFinite(decidedAt.getTime()) ||
          !(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) {
        throw new AppError(503, "Approval timing unavailable");
      }
      if (expiresAt <= decidedAt) throw approval.type === "EXTERNAL_CONTROL" ? controlRefused("Approval expired") : new AppError(409, "Approval expired");
      // A supplied proof must verify: never fall back to an unstamped decision.
      const supplied = client !== undefined && client !== null;
      const stamp = supplied ? await verifyDecisionClient(tx, req.auth!,
        { id: approval.id, actionHash: approval.actionHash ?? null }, decision, client, decidedAt.getTime()) : null;
      if (supplied && !stamp) throw new AppError(409, "Decision client not verified");
      if (siteQuestion && siteQuestion !== "invalid" && decision === "APPROVED" && stamp?.channel !== siteQuestion.choice.surface) {
        throw new AppError(409, "Approve this on the device that was asked");
      }

      // Atomic state transition — only the row that's still PENDING wins.
      const claim = await tx.approval.updateMany({
        where: { id: approval.id, status: "PENDING",
          ...(review ? { consumedAt: null, expiresAt: { gt: decidedAt } } : {}),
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
                  decidedAt: { gte: approval.expiresAt ? new Date(approval.expiresAt.getTime() - REVIEW_WINDOW_MS) : approval.createdAt } } } }]),
            ] } : {}),
            pipeline: { company: { ...memberCompany(req.auth!), ...(review ? { id: companyId } : {}) } },
          },
        },
        data: {
          status: decision,
          decidedBy: req.auth!.userId,
          decidedAt,
          ...(stamp ? { decidedChannel: stamp.channel, decidedClientId: stamp.clientId } : {}),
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
          if (o && !(!o.ok && o.reason === "illegal_transition")) {
            assertTransitioned(o, { status: 409, message: "Run cannot be failed from its current state" });
          }
        }
        // APPROVED: leave the run as-is; the post-tx claim block drives it. A run that is ALREADY CANCELLED when this decision
        // commits is not taken over: the claim above rolls back with this error and the proposal stays PENDING until it
        // expires (BRA-227 PR-1b(b), DÜŞÜK-1). NOT covered (pre-existing, separate follow-up): a /stop that lands in the few
        // milliseconds between this transaction and resumeToRunning below can still be undone by the takeover.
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
    });

    if (!result.won) {
      // Lost the claim. A human admin who decided leaves decided_by set; /stop and the expiry cron close an approval with
      // decided_by NULL (it is a FK to users), so those must not be reported as "another admin" (BRA-227 PR-1b(b), -5).
      let closedBySystem = false;
      let expired = false;
      try {
        const now = await prisma.approval.findFirst({
          where: { id: approval.id, run: { pipeline: { company: memberCompany(req.auth!) } } },
          select: { decidedBy: true, status: true },
        });
        // The database suppresses late claims even between hourly sweeps.
        expired = now?.status === "PENDING";
        closedBySystem = !!now && now.decidedBy === null;
      } catch { /* the text is cosmetic: keep the status code and the old wording */ }
      if (expired && result.notReady) throw new AppError(409, "The run is not waiting for this yet; try again", undefined, RUN_NOT_READY);
      if (expired) throw approval.type === "EXTERNAL_CONTROL" ? controlRefused("Approval expired") : new AppError(409, "Approval expired");
      throw new AppError(409, closedBySystem
        ? "Approval was closed by the system (the run was stopped or the approval expired)"
        : "Approval was just decided by another admin");
    }

    // Refused here: the copy that waits on the phone must not be answered any more.
    if (siteQuestion && siteQuestion !== "invalid") await withdrawPhoneQuestion(siteQuestion);

    // EXTERNAL_CONTROL: the approved decision is a control command on a
    // connected automation (trigger / pause / resume). Run it now — OUTSIDE the
    // transaction, since it does network I/O — then feed the outcome back to the
    // agent as a SteeringMessage(INPUT) so the run resumes with the result. A
    // failure does NOT block resume: the agent sees the error and decides next.
    if (decision === "APPROVED" && approval.type === "EXTERNAL_CONTROL") {
      const meta =
        approval.metadata && typeof approval.metadata === "object" && !Array.isArray(approval.metadata)
          ? (approval.metadata as Record<string, unknown>)
          : {};
      const connectionId = typeof meta.connectionId === "string" ? meta.connectionId : "";
      const action = (typeof meta.action === "string" ? meta.action : "") as "TRIGGER" | "PAUSE" | "RESUME" | "RETRY" | "STOP";
      const targetId = typeof meta.targetId === "string" ? meta.targetId : "";
      let resultText: string;
      // False until the approval is spent, directly before the platform is called: a refusal up to there
      // certainly sent nothing and leaves the approval unspent.
      let attempted = false;
      let effect: Awaited<ReturnType<typeof spendControl>>["effect"];
      const settleEffect = (how: "acknowledge" | "release") =>
        effect?.[how]().catch(() => taskLogger.warn({ runId: approval.runId, how }, "Control effect could not be settled"));
      try {
        const conn = await prisma.externalConnection.findFirst({
          where: { id: connectionId, tenantId: actor.tenantId, OR: companyScope(companyId) },
        });
        if (!conn) throw new Error("connection not found");
        // ENT-10 d: `from` is the state the decision found the run in. With JOB_STATE_DUAL_WRITE off a decision also
        // restarts a paused or failed run, so the send-time check alone would see it RUNNING. Such a control is not sent.
        if (!isActiveRun(result.from)) {
          throw new Error("The run was not active when this was approved");
        }
        // AJS-12: re-verify right before the credential is decrypted for the call.
        if (!boundTarget(conn, meta)) throw new Error("control target changed");
        if (!review) await checkControl(conn);
        // Everything that can refuse is checked again in the spend itself (n8n-approval.ts).
        const beforeSend = async () => {
          const spent = await spendControl(approval, actor, companyId, conn, review);
          effect = spent.effect;
          attempted = true;
          return spent.permit;
        };
        const r = await runControlAction({ conn, actor: actor.userId, type: action, targetId, beforeSend });
        await settleEffect("acknowledge");
        resultText = `External control ${action} executed: ${r.detail ?? "ok"}`;
      } catch (err) {
        // A database error text can name hosts and code paths; the agent only needs to know that it was internal.
        const internal = err instanceof Error && err.name.startsWith("Prisma");
        if (internal) taskLogger.warn({ runId: approval.runId, err: err.name }, "External control stopped by a database error");
        const reason = (internal ? "Internal error" : err instanceof Error ? err.message : String(err)).replace(/\.+$/, "");
        const failure = attempted ? controlFailureOf(err) : "NOT_REACHED";
        // Certainly not done: a fresh approval may ask for the same action again. An unknown outcome keeps the key.
        if (failure !== "UNKNOWN") await settleEffect("release");
        resultText = failure === "REFUSED"
          ? `External control ${action} failed: ${reason}`
          : failure === "NOT_REACHED"
            ? `External control ${action} was not run: ${reason}. This approval sent nothing to the platform.`
            : `External control ${action}: outcome unknown. ${reason}. It is not sent again by itself${effect ? ", and the same action is refused for the rest of this run" : ""}.`;
      }
      // The run must continue even if this message cannot be saved: without it the agent is told that the outcome is
      // unknown and that it must not repeat the call (pipeline/approval-resume.ts).
      const tell = async () => {
        await prisma.steeringMessage.create({
          data: {
            runId: approval.runId,
            kind: "INPUT",
            content: resultText.slice(0, 4000),
            createdBy: actor.userId,
          },
        });
      };
      await tell().catch(tell).catch((err) => taskLogger.error({ runId: approval.runId, approvalId: approval.id,
        err: (err as Error)?.name }, "External control result could not be saved for the agent"));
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
        let startedFrom: JobState = "FAILED";
        try {
          startedFrom = (await tenantTx(async (tx) => {
            const resumed = await resumeToRunning(tx, approval.runId, tenantId, { rejectIfAlreadyRunning: isJobStateDualWriteEnabled() });
            await holdRunResumes(tx, approval.runId, tenantId);
            // ENT-10 d: same mark as an approval that restarts the run (read by n8n-approval.ts).
            if (!isActiveRun(resumed.from)) {
              await tx.activityLog.create({ data: { tenantId, actor: req.auth!.userId, action: "approval.takeover_started",
                resource: "approval", resourceId: approval.id, details: { runId: approval.runId, restartedInactiveRun: true,
                  staleControls: await staleControls(tx, tenantId, approval.runId) } } });
            }
            await recordRunConsent(tx, { tenantId, runId: approval.runId }, req.auth!.userId);
            return resumed;
          })).from;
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
              revertRunAfterEnqueueFailure(tx, approval.runId, tenantId, startedFrom),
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
        return res.json({ success: true, decision, claimFailed: true, error: reason });
      }

      return res.json({ success: true, decision });
    }

    // On APPROVED, the run is now back to RUNNING but no BullMQ worker is
    // listening — re-enqueue so the runner picks the resume cursor. The
    // current runner replays from step group 0; per-step idempotency keys
    // keep most external side effects safe. (REJECTED leaves the run as
    // CANCELLED — no enqueue needed.) HANDOFF handled its own enqueue above.
    if ((decision === "APPROVED" || approval.type === "SANDBOX_ESCAPE") && result.enqueue) {
      try {
        await enqueueResume(approval.runId, approval.id, req.auth!.tenantId);
      } catch (err) {
        // Enqueue failures are recoverable; surface them in the logs.
        const { logger } = await import("../../lib/logger");
        // 02c-3: a RUNNING run without a job cannot be resumed (/resume is a 400 on
        // RUNNING) — put it back where this decision found it, only while it is still
        // RUNNING (a /stop, completion or failure in the meantime is never undone).
        // ENT-10: no answer in time is no failure: the job may still arrive. The run stays RUNNING, and the open mark
        // lets approval-resume-sweeper.ts look for the job and queue it when there is none.
        const late = err instanceof QueueTimeoutError;
        const reverted = !late && await tenantTx(async (tx) => {
          const back = await revertRunAfterEnqueueFailure(tx, approval.runId, req.auth!.tenantId, result.from);
          // A run that goes back to waiting has no open approval left, so nobody would be asked again: its mark stays
          // open. One that was paused or failed before is continued by hand, as before.
          if (back && result.from !== "NEEDS_APPROVAL") await closeResume(tx, approval.id, req.auth!.tenantId, "put_back");
          return back;
        }).catch(() => false);
        logger.error(
          { runId: approval.runId, reverted, late, err },
          "Run not re-enqueued after approval — the resume sweeper continues it once the queue answers; a run put back to paused or failed needs /resume",
        );
      }
    }

    res.json({ success: true, decision });
  } catch (err) { next(err); }
});
