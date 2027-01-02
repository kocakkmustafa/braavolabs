import { paidOnce } from "../../middleware/paid-once";
import type { Prisma } from "@prisma/client";
import { controlsJustSent } from "../external/n8n-approval";
import { recordRunConsent } from "../../services/run-consent";
import { executorSettlement } from "./scheduled-host";
import { asleepComputer } from "./executor-power";
import { RUN_DETAIL_APPROVAL_SELECT, runDetailApproval } from "../approval/list-select";
import { sessionsEnabled } from "../../lib/work-session";
import { sessionChanges } from "../spend-cap/work-session";
import { readWorkSessionUsage } from "./work-session-usage";
import { readReceiptUsage } from "./receipt-usage";
import { costLabels } from "./cost-attribution";
import { runCostConsentEnabled } from "../spend-cap/run-cost-quote";
import { assertCostLimitEnforced, readRunCostConsent } from "../spend-cap/run-cost-consent";
import { detailHost, listHosts } from "./run-host";
import { runWithTenant } from "../../lib/tenant-context";
import { isAccountClosed } from "../../lib/account-closure";
import { sessionEnded } from "../../lib/session-version";
import { memberCompany } from "../../lib/company-scope";
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { tenantTxDb } from "../../lib/tenant-tx-db";
import { AppError } from "../../middleware/error";
import { ScopeStopError } from "../pipeline/scope-stop-guard";
import { isRetiredRefusal } from "../../lib/retired-models";
import { scopeStopEnabled } from "../governance/scope-stop";
import { rateLimit } from "../../middleware/rateLimit";
import { logger } from "../../lib/logger";
import { redis } from "../../lib/redis";
import { runEventChannel, getBufferedRunEvents } from "../../lib/runEvents";
import { enqueueRun } from "../pipeline/runner";
import { isManagerDispatchRow } from "../pipeline/reserved-step-names";
import { chatCompletion, getTenantAIConfig, LOCAL_PROVIDERS, type AIProviderType } from "../../services/ai-client";
// D-013: resolveTenantCompletionLink is used ONLY for the /:id/explain
// single-completion call below — it honors the same D-009 policy the run
// loop does (BYOK → counted trial → opt-in/PAID system → honest error). The
// /:id/handoff route's getTenantAIConfig call is a best-effort AUDIT lookup
// (records fromProvider on the ledger, never dials the LLM) and stays on the
// plain getTenantAIConfig import.
import { listTenantProviderLinks, isCloudBlockedByLocalDefault, LOCAL_DEFAULT_CLOUD_BLOCKED_MESSAGE, resolveTenantCompletionLink, commitTrialCompletion, refundTrialCompletion } from "../../services/provider-chain";
import { assertKeylessLocalBaseUrl } from "../../services/takeover-config";
import { createHandoff, claimHandoff, HandoffClaimError, cancelOpenHandoffForRun, reopenClaimedHandoff } from "./handoff.service";
import { hasOpenApproval } from "../approval/exact-action";
import { endQuestions } from "../approval/open-gate";
import { isStepApprovalGateEnabled, resolveStepByIdentity, stepRequiresApproval } from "../pipeline/step-approval";
import { isOrderedReviewGateEnabled } from "../pipeline/ordered-review";
import { hasOrderedReview } from "../pipeline/ordered-review-signer";
import { milestoneWaitedFor } from "../pipeline/milestone-park";
import { STAGE_NOT_APPROVED, stageNeedsApproval } from "../pipeline/stage-approval";
import { transitionRun, isJobStateDualWriteEnabled, currentJobState, type TransitionOutcome } from "./transition";
import { RUN_NOT_READY, askForBudget, leaveToolPause, noStepAtWork, assertTransitioned, resumeToRunning, AlreadyRunningError, revertRunAfterEnqueueFailure, endOfLastTry } from "./resume";
import { closeRunResumes, holdRunResumes } from "./resume-job";
import { decideResume, toLegacyStatus, type JobState } from "./job-state";
import { evaluateRetryBudget, retryLimit } from "./retry";
import { stepAllowanceMicros } from "../pipeline/loop-budget";
import { addRerunCost, admitStepRerun } from "../spend-cap/step-rerun";
import { isPlaybookConfig } from "../templates/playbook";
import { readRunCostSeed, startOfPassUsd } from "../pipeline/step-cost";
import { toJobReceiptDto } from "./receipt";
import { assignRunOwner, approveRunDelivery } from "./delivery";
import { buildCodeSummary, buildReceiptSummaries } from "./code-summary";
import { loadCodeSummaryCalls, loadEvidencePack } from "./load-evidence-pack";
import { env } from "../../config/env";
import { toPublicCompany } from "../company/redact";
import { publicPipeline } from "../pipeline/public-pipeline";
import { OUTSIDE_TRIGGER, notAnchorRun, publicRun } from "./anchor-run";
import { INBOX_BUCKETS, jobBucket, type InboxBucket, type RunEvent } from "@ai-company-os/core";
import { bucketWhere, isInboxBucket, jobStaleAfterMs } from "./job-bucket-query";
import { loadRunActivity } from "./activity";
import { afterCursorWhere, decodeCursor, encodeCursor, LIST_ORDER, parseLimit } from "./list-cursor";
import { isEffect, publicStepInput, publicTranscript } from "./effect-input";
import { isRemoteExec } from "./remote-input";
import { executorContractEnabled } from "./executor-dispatch";
import { deriveStepGraph } from "./step-graph";
import { lockRunForSteering, refuseDuringSignedStep, refuseHandoffOfReviewedStep } from "./steering";
import { editChat, loadChat, postChat, CHAT_RATE_LIMIT } from "./chat";
import { rowSummarySelect, withRowSummary } from "./row-summary";
import { ownRunStep } from "./own-run-step";
import { rerunStand } from "./rerun-stand";
import { rerunOwned } from "./run-owner";
import { withRunOwnerActor } from "../../services/team-model-policy";
import { assertSeat } from "../team-seats/gate";
import { errorReasonField, withStepReasons } from "../spend-cap/refusal-reason";
import { readRefusalMarks } from "../spend-cap/refusal-mark";
import { runSpendStop } from "../spend-cap/spend-stop";
import { toPublicRun } from "./public-run";
import { computerSteps } from "./computer-steps";
import { targetField } from "./computer-target";
import { notTheirComputer } from "./computer-task";
import { bindDigestCeiling, digestRunBudget, digestRunRefusal } from "../digest/digest-run-budget";
import { wakeAfterClose } from "../../lib/lock-wake";

export const runRouter = Router();
runRouter.use(authMiddleware);

// Includes chat, steering, receipts and delivery delegated to tenant-scoped services.
// Step routes also call their parameter "id", but it identifies a step, not a run.
runRouter.param("id", async (req, _res, next, id: string) => {
  try {
    const scope = { pipeline: { company: memberCompany(req.auth!) } };
    const found = req.route.path.startsWith("/steps/")
      ? await prisma.runStep.findFirst({ where: { id, run: scope }, select: { id: true } })
      : await prisma.run.findFirst({ where: { id, ...scope }, select: { id: true } });
    if (!found) throw new AppError(404, req.params.messageId ? "Message not found" : "Run not found");
    next();
  } catch (err) { next(err); }
});

// "Explain this failure" calls the tenant's own LLM — throttle per-tenant so a
// rage-click on the Explain button can't rack up provider cost.
const explainLimiter = rateLimit({ windowMs: 60_000, maxRequests: 10, keyPrefix: "rl:run:explain" });

// Handoff create/continue can enqueue a run — throttle per-tenant so a
// mis-scripted client can't stack ledgers/jobs (same shape as explainLimiter).
// Ayarlar chat.ts CHAT_RATE_LIMIT (testle paylaşılır). Redis çökünce fail-closed (rateLimit.ts).
const chatLimiter = rateLimit(CHAT_RATE_LIMIT);
const handoffLimiter = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:run:handoff" });

/**
 * Validate a takeover target (§2.5 — B4c). The requested provider must be one
 * the tenant CONFIGURED (a BYOK link) or a keyless-local provider (Ollama / LM
 * Studio / Custom). Enforces the prod baseUrl rule: in production (and not
 * OFFLINE_MODE) a keyless-local takeover MUST carry an explicit baseUrl —
 * PROVIDER_BASE_URLS' localhost default points at Lightsail's OWN localhost and
 * would break the orchestration-only invariant. Throws AppError(400) on any
 * violation; returns nothing on success.
 */
async function assertValidTakeoverTarget(
  tenantId: string,
  provider: AIProviderType,
  baseUrl: string | undefined,
): Promise<void> {
  const isLocal = LOCAL_PROVIDERS.has(provider);

  if (isLocal) {
    // B4c: prod keyless-local devir MUST carry a baseUrl — the localhost
    // default is Lightsail's own loopback (orchestration-only violation). The
    // rule lives in ONE place (takeover-config) so the claim boundary here and
    // the resume boundary (T6) enforce it identically; translate its throw into
    // the HTTP 400 this endpoint contracts.
    try {
      assertKeylessLocalBaseUrl(provider, baseUrl);
    } catch (err) {
      throw new AppError(400, (err as Error).message);
    }
    return; // keyless-local is always a valid target shape
  }

  // Cloud provider: must be a link the tenant actually configured.
  const links = await listTenantProviderLinks(tenantId);
  if (!links.some((l) => l.provider === provider)) {
    if (await isCloudBlockedByLocalDefault(tenantId, provider)) {
      throw new AppError(400, LOCAL_DEFAULT_CLOUD_BLOCKED_MESSAGE);
    }
    throw new AppError(
      400,
      `Provider ${provider} is not configured for this workspace. Add it in Settings → AI Provider, or hand off to a self-hosted provider with a base URL.`,
    );
  }
}

// GET /api/v1/runs — işler gelen kutusu listesi (BRA-P0-04b).
// ?bucket=working|needs_approval|done|stuck (yoksa hepsi, DRAFT hariç) · ?limit=1..100 (25) · ?cursor=opak
// · ?companyId=<id> (BRA-P0-11a: şirkete süzer; başka kiracının şirketi sızdırmadan boş döner ve `counts` hep 0).
// companyId verilirse yanıta `counts` (kova başına TOPLAM, sayfa/cursor/bucket'tan bağımsız) eklenir.
// Dar select: ham Run satırı / Company.config DÖNMEZ (BRA-SEC-01).
runRouter.get("/", async (req, res, next) => {
  try {
    const { bucket: bucketQ, cursor: cursorQ, companyId: companyQ } = req.query;
    if (bucketQ !== undefined && !isInboxBucket(bucketQ)) {
      throw new AppError(400, "Invalid bucket. Use working, needs_approval, done or stuck.");
    }
    const limit = parseLimit(req.query.limit, 25);
    if (limit === null) throw new AppError(400, "Invalid limit. Use an integer between 1 and 100.");
    const cursor = cursorQ === undefined ? undefined : decodeCursor(cursorQ);
    if (cursor === null) throw new AppError(400, "Invalid cursor.");
    if (companyQ !== undefined && (typeof companyQ !== "string" || companyQ.length === 0 || companyQ.length > 128)) {
      throw new AppError(400, "Invalid companyId.");
    }
    const companyId = companyQ as string | undefined;

    const now = new Date();
    const staleAfterMs = jobStaleAfterMs();
    const tenantScope = { pipeline: { company: memberCompany(req.auth!) }, ...notAnchorRun };
    const companyScope = companyId ? [{ pipeline: { companyId } }] : [];
    const rows = await prisma.run.findMany({
      where: {
        AND: [
          tenantScope,
          ...companyScope,
          bucketWhere(bucketQ as InboxBucket | undefined, now, staleAfterMs),
          ...(cursor ? [afterCursorWhere(cursor)] : []),
        ],
      },
      select: {
        id: true,
        pipelineId: true,
        status: true,
        state: true,
        resultStatus: true,
        trigger: true,
        costUsd: true,
        startedAt: true,
        completedAt: true,
        heartbeatAt: true,
        createdAt: true,
        updatedAt: true,
        pipeline: { select: { id: true, name: true, company: { select: { id: true, name: true } } } },
        ...rowSummarySelect(req.auth!.tenantId), // BRA-UX-API-04: agentName + riskLevel (tek sorgu, iç içe select)
      },
      orderBy: LIST_ORDER,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const labels = await costLabels(req.auth!.tenantId, page.map(r => r.id));
    // MOB-04: where each running row is worked on; null while RUN_EXECUTION_HOST is off.
    const hosts = await listHosts(req.auth!, page);
    if (labels || hosts) res.set("Cache-Control", "private, no-store");
    const runs = page.map((raw) => withRowSummary(raw)).map((r) => ({
      ...r,
      ...labels?.(r.id),
      ...hosts?.get(r.id),
      bucket: jobBucket({
        state: r.state,
        status: r.status,
        resultStatus: r.resultStatus,
        heartbeatAt: r.heartbeatAt,
        now,
        staleAfterMs,
      }),
    }));
    const nextCursor = rows.length > limit ? encodeCursor(page[page.length - 1]) : null;
    if (!companyId) {
      res.json({ runs, nextCursor });
      return;
    }
    // Kova sayıları: aynı kiracı+şirket kapsamı, bucketWhere ile (SQL tarafı; sayfa kırpmasından etkilenmez).
    const buckets = INBOX_BUCKETS as readonly InboxBucket[];
    const totals = await Promise.all(
      buckets.map((b) => prisma.run.count({ where: { AND: [tenantScope, ...companyScope, bucketWhere(b, now, staleAfterMs)] } })),
    );
    const counts = Object.fromEntries(buckets.map((b, i) => [b, totals[i]]));
    res.json({ runs, nextCursor, counts });
  } catch (err) { next(err); }
});

// GET /api/v1/runs/:id — run detail with steps and tool calls
runRouter.get("/:id", async (req, res, next) => {
  try {
    const run = await prisma.run.findUnique({
      where: { id: req.params.id },
      include: {
        steps: {
          include: { toolCalls: true },
          orderBy: { stepIndex: "asc" },
        },
        pipeline: { include: { company: true } },
        approvals: { select: RUN_DETAIL_APPROVAL_SELECT },
      },
    });
    if (!run || run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Run not found");
    }
    // BRA-SEC-01: tenant check above used the raw row; strip company secrets from the response.
    // BRA-P2-04: adımlara order/group/dependsOn/parentStepId ek alanları (saf türetme, migration yok).
    const graph = deriveStepGraph(run.steps, run.pipeline);
    const marks = await readRefusalMarks({ tenantId: req.auth!.tenantId, resource: "run", resourceId: run.id },
      [run.error, ...run.steps.flatMap(s => [s.error, s.reasoning, ...(s.toolCalls ?? []).map(c => c.error)])]);
    const steps = run.steps.map(({ outsideActionAt: _internal, ...s }) => withStepReasons({ ...s, ...graph.get(s.id), input: publicStepInput(s.input), transcript: publicTranscript(s.transcript) }, marks));
    const labels = await costLabels(req.auth!.tenantId, [run.id]);
    const receipts = process.env.RUN_RECEIPT_USAGE === "true"
      ? await readReceiptUsage(req.auth!.tenantId, run.id) : undefined;
    const session = receipts && sessionsEnabled() ? { workSessionUsage: await readWorkSessionUsage(req.auth!, run.id) } : {};
    let host = await detailHost(req.auth!, run, session.workSessionUsage);
    if (host.executionHost && host.executionHost !== "server") host = { ...host, ...await asleepComputer(req.auth!, run) };
    const settlement = await executorSettlement(req.auth!, run);
    if (host.executionHost || settlement || labels || receipts || "workSessionUsage" in session || runCostConsentEnabled()) res.set("Cache-Control", "private, no-store");
    // MAL-04 p: companyId for a run-level raise entry; spendStop (null unless the run FAILED on a reached limit).
    const target = targetField(req.auth!, run);
    if (target.targetComputerId) res.set("Cache-Control", "private, no-store");
    const companyId = run.pipeline.companyId;
    const spendStop = runSpendStop(run, companyId, run.pipeline.id);
    // MAL-02: the cost limit a person approved before the start; null = no recorded consent.
    const consent = runCostConsentEnabled() ? { costConsent: await readRunCostConsent(req.auth!.tenantId, run.id) } : {};
    const waitingFor = await milestoneWaitedFor(run, req.auth!.tenantId); // AJS-09: absent unless the run waits for a milestone's record
    const onComputer = await computerSteps(req.auth!.tenantId, run); // BIL-08: absent unless a step asked for something on a computer
    if (onComputer.computerSteps) res.set("Cache-Control", "private, no-store");
    res.json({ ...toPublicRun(publicRun(run)), ...errorReasonField(run.error, marks, { paid: Number(run.costUsd ?? 0) > 0 }), ...(waitingFor ? { waitingFor } : {}), ...target, ...consent, ...session, ...(receipts ? { receiptUsage: receipts } : {}), ...host, ...settlement, ...labels?.(run.id), steps, ...onComputer, approvals: run.approvals.map(runDetailApproval), pipeline: { ...publicPipeline(run.pipeline), company: toPublicCompany(run.pipeline.company) }, companyId, spendStop });
  } catch (err) { next(err); }
});

// POST /api/v1/runs/:id/explain — AI-generated plain-language explanation of a
// FAILED run. Calls the tenant's own configured LLM (their key, low risk —
// we're explaining an error, not routing customer data) and returns a short
// explanation + a one-line suggested fix.
//
// The UI labels the result as an "AI explanation" — it's a best-effort
// interpretation of the error string, not a guarantee.
runRouter.post("/:id/explain", paidOnce("run.explain"), explainLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const runIdParam = req.params.id as string;
    // Tenant-scope via relation traversal (same lightweight pattern as the
    // /steer route). Kept include-free on purpose: a second rich-`include`
    // findUnique in this file pushes Prisma's generated overload union past
    // TS's complexity limit and collapses inference. The failed step is
    // fetched separately below.
    const run = await prisma.run.findFirst({
      where: { id: runIdParam, pipeline: { company: { tenantId: req.auth!.tenantId } } },
    });
    if (!run) {
      throw new AppError(404, "Run not found");
    }
    if (run.status !== "FAILED") {
      throw new AppError(400, "Only failed runs can be explained.");
    }

    // The error usually lives on the run; the failed step (if any) gives the
    // model extra context (which step, and why the agent was doing it).
    const failedStep = await prisma.runStep.findFirst({
      where: { runId: run.id, status: "FAILED" },
      orderBy: { stepIndex: "asc" },
    });
    const errorText = (run.error ?? failedStep?.error ?? "").trim();
    if (!errorText) {
      throw new AppError(400, "This run has no recorded error to explain.");
    }

    const company = scopeStopEnabled()
      ? await prisma.pipeline.findFirst({ where: { id: run.pipelineId, company: { tenantId: req.auth!.tenantId } }, select: { companyId: true } })
      : null;

    // Resolve the tenant's D-009 chain head (BYOK → counted trial → opt-in/
    // PAID system → honest error). If NOTHING may serve (BYOK-less FREE with a
    // spent trial, unusable-key tenant that never opted into system fallback,
    // etc.) return a friendly 400 instead of a 500 — the feature is optional,
    // and a keyless tenant never silently reaches the shared system key here.
    let link;
    try {
      link = await resolveTenantCompletionLink(req.auth!.tenantId);
    } catch {
      throw new AppError(
        400,
        "No AI provider configured. Add one in Settings → AI Provider to use AI explanations.",
      );
    }
    const aiConfig = link.config;

    const systemPrompt =
      "You are a senior automation engineer helping a non-technical operator " +
      "understand why their AI workflow run failed. Be concise, calm, and plain-spoken. " +
      "Respond ONLY with a compact JSON object, no markdown, exactly this shape:\n" +
      '{ "explanation": "2-3 short sentences in plain language explaining what went wrong", ' +
      '"suggestedFix": "one short actionable sentence" }';

    const userMessage =
      `A workflow run failed.\n` +
      (failedStep?.name ? `Failed step: ${failedStep.name}\n` : "") +
      (failedStep?.reasoning ? `Step reasoning: ${failedStep.reasoning.slice(0, 800)}\n` : "") +
      `Error message:\n${errorText.slice(0, 1500)}\n\n` +
      `Explain this in plain language and suggest one fix.`;

    let result;
    try {
      result = await chatCompletion(
        aiConfig,
        systemPrompt,
        [{ role: "user", content: userMessage }],
        512,
        ...(company ? [{ stopScope: { companyId: company.companyId } }] : []),
      );
    } catch (err) {
      logger.warn(
        { runId: run.id, tenantId: req.auth!.tenantId, err },
        "run explain LLM call failed",
      );
      // Refund an unused hosted-trial cost reservation before rethrowing —
      // symmetric with the commit below (exactly one of the two must fire).
      await refundTrialCompletion(req.auth!.tenantId, link.source);
      if (err instanceof ScopeStopError || isRetiredRefusal(err)) throw err;
      throw new AppError(502, "Couldn't reach your AI provider to generate an explanation. Try again shortly.");
    }
    // Count the trial slot only after a successful serve (D-009/D-013 parity).
    await commitTrialCompletion(req.auth!.tenantId, link.source, result);

    // Parse the JSON the model returned; tolerate markdown fences and fall back
    // to using the raw text as the explanation if it isn't valid JSON.
    let explanation = "";
    let suggestedFix = "";
    try {
      const cleaned = result.content.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
      const parsed = JSON.parse(cleaned) as { explanation?: string; suggestedFix?: string };
      explanation = (parsed.explanation ?? "").trim();
      suggestedFix = (parsed.suggestedFix ?? "").trim();
    } catch {
      explanation = result.content.trim().slice(0, 600);
    }
    if (!explanation) {
      explanation = result.content.trim().slice(0, 600) || "The AI could not produce an explanation for this error.";
    }

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "run.explain",
        resource: "run",
        resourceId: run.id,
        details: { provider: result.provider, model: result.model },
      },
    });

    res.json({
      explanation,
      suggestedFix,
      provider: result.provider,
      model: result.model,
      generatedByAi: true,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/runs/:id/stop
runRouter.post("/:id/stop", async (req, res, next) => {
  try {
    const run = await prisma.run.findUnique({
      where: { id: req.params.id },
      include: { pipeline: { include: { company: true } } },
    });
    if (!run || run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Run not found");
    }
    // ADR-0001 table: with JOB_STATE_DUAL_WRITE on, a not-yet-started (PENDING)
    // run can be cancelled too; off, PENDING is still a 400 as before.
    const stoppable: Array<typeof run.status> = ["RUNNING", "PAUSED", "WAITING_APPROVAL"];
    if (isJobStateDualWriteEnabled()) stoppable.push("PENDING");
    if (!stoppable.includes(run.status)) {
      throw new AppError(400, "Run is not in a stoppable state");
    }

    const ended: Array<{ type: string; metadata: unknown }> = [];
    let alreadySent: Array<{ approvalId: string; action: string; targetId: string }> = [];
    await tenantTx(async (tx) => {
      // BRA-227 PR-1a: a stopped run must not keep an undecided approval. Left PENDING, a later "approve" used to
      // be able to move the CANCELLED run back to RUNNING and enqueue it (flag OFF). The gate is closed with the
      // stop itself (REJECTED), in the same transaction. A HANDOFF takeover proposal is closed too (PR-1b(b), DÜŞÜK-1):
      // it normally lives on a FAILED run (which /stop refuses), but it is opened while the run is still momentarily
      // RUNNING, and an "approve" after a stop in that window would have taken over the CANCELLED run. Its OPEN ledger
      // is cancelled with it.
      // LOCK ORDER (Codex P1): the decide path (approval/router.ts) claims the approval row first and then locks the
      // run (driveApprovedRun / cancelRunAfterReject). /stop therefore closes the approvals FIRST and transitions the
      // run SECOND, so both paths take approval -> run and a concurrent stop + decide cannot deadlock. A refused
      // transition (400) throws inside this tenantTx and rolls the approval closures back.
      const tenantScope = { pipeline: { company: { tenantId: req.auth!.tenantId } } };
      const open = (await tx.approval.findMany({
        where: { runId: run.id, status: "PENDING", run: tenantScope },
        select: { id: true, type: true, metadata: true },
        // deterministic lock order when a run has 2+ open approvals (two concurrent /stop calls must not lock them crosswise)
        orderBy: { id: "asc" },
      })) as Array<{ id: string; type: string; metadata: unknown }>;
      const closedIds: string[] = [];
      for (const a of open) {
        const closed = await tx.approval.updateMany({
          where: { id: a.id, status: "PENDING", run: tenantScope },
          // decidedBy stays NULL on purpose: approvals.decided_by is a FOREIGN KEY to users(id) (init migration), a
          // "system:*" marker would be rejected by the database. The actor is the operator who stopped the run.
          data: { status: "REJECTED", decidedAt: new Date() },
        });
        if (closed.count === 1) {
          closedIds.push(a.id);
          ended.push(a);
        }
        if (closed.count === 1 && a.type === "HANDOFF") {
          const meta = a.metadata && typeof a.metadata === "object" && !Array.isArray(a.metadata) ? (a.metadata as Record<string, unknown>) : {};
          const handoffId = typeof meta.handoffId === "string" ? meta.handoffId : "";
          if (handoffId) {
            await tx.handoffLedger.updateMany({
              where: { id: handoffId, status: "OPEN", tenantId: req.auth!.tenantId, runId: run.id },
              data: { status: "CANCELLED", completedAt: new Date() },
            });
          }
        }
      }
      const o = await transitionRun(tx, run.id, "CANCELLED", {
        tenantId: req.auth!.tenantId,
        extra: { completedAt: new Date() },
        // A concurrent expiry may already have cancelled this run while
        // stop waited on its approval. Do not stamp a second completion.
        onlyIfStatus: stoppable,
        legacyUnchecked: true,
      });
      // If expiry won, keep any sibling closures made by this in-flight
      // stop. A different terminal state must still roll the closures back.
      if (!o.ok) {
        const current = closedIds.length ? await tx.run.findFirst({
          where: { id: run.id, ...tenantScope },
          select: { status: true },
        }) : null;
        if (current?.status !== "CANCELLED") {
          assertTransitioned(o, { status: 400, message: "Run is not in a stoppable state" });
        }
      }
      for (const id of closedIds) {
        await tx.activityLog.create({
          data: {
            tenantId: req.auth!.tenantId,
            actor: req.auth!.userId,
            action: "approval.closed_by_stop",
            resource: "approval",
            resourceId: id,
            details: { runId: run.id, closedBy: "system:stop" },
          },
        });
      }
      if (!o.ok || o.noop) return;
      alreadySent = await controlsJustSent(tx, run.id, req.auth!.tenantId);
      await tx.activityLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          actor: req.auth!.userId,
          action: "run.stop",
          resource: "run",
          resourceId: run.id,
          ...(alreadySent.length ? { details: { alreadySent } } : {}),
        },
      });
    });
    await endQuestions(req.auth!.tenantId, ended);

    // Only then: the answer of every other stop is unchanged.
    res.json({ success: true, status: "CANCELLED", ...(alreadySent.length ? { alreadySent } : {}) });
  } catch (err) { next(err); }
});

/** OTO-02: the run of an outside program's ask has nothing to execute, also after the ask is over. */
function refuseOutside(run: { trigger: string }): void {
  if (run.trigger === OUTSIDE_TRIGGER) throw new AppError(409, "This run holds the question of an outside program; there is nothing to start");
}

// POST /api/v1/runs/:id/pause
runRouter.post("/:id/pause", async (req, res, next) => {
  try {
    const run = await prisma.run.findUnique({
      where: { id: req.params.id },
      include: { pipeline: { include: { company: true } } },
    });
    if (!run || run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Run not found");
    }
    refuseOutside(run); // paused, it could never take a yes again

    // Off: unconditional status write as before. On: a finished run
    // (COMPLETED/FAILED/CANCELLED) is refused with 409 (ADR-0001 table).
    await tenantTx(async (tx) => {
      const o = await transitionRun(tx, run.id, "PAUSED", { tenantId: req.auth!.tenantId, legacyUnchecked: true });
      assertTransitioned(o, { status: 409, message: "Run is finished and cannot be paused" });
      if (!o.ok || o.noop) return;
      await tx.activityLog.create({
        data: { tenantId: req.auth!.tenantId, actor: req.auth!.userId, action: "run.pause", resource: "run", resourceId: run.id },
      });
    });

    res.json({ success: true, status: "PAUSED" });
  } catch (err) { next(err); }
});

// POST /api/v1/runs/:id/resume
//
// Resume must do two things: flip status back to RUNNING AND re-enqueue
// the BullMQ job. Without the re-enqueue the run sits in RUNNING forever
// because the worker that exited on PAUSED never picks it back up. Note
// that the runner currently restarts from step group 0 on a new job
// pickup — fully step-cursor-aware resumption is on the roadmap. The
// trade-off (replay a few steps vs. permanent stuck-RUNNING) is
// preferable, and the runner's per-step idempotency keys avoid duplicate
// side effects on most replayable steps.
runRouter.post("/:id/resume", async (req, res, next) => {
  try {
    const run = await prisma.run.findUnique({
      where: { id: req.params.id },
      include: { pipeline: { include: { company: true } } },
    });
    if (!run || run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Run not found");
    }
    refuseOutside(run);
    if (notTheirComputer(run, req.auth!.userId)) throw new AppError(409, "Only its owner can start a run for a computer again.", undefined, "RUN_HAS_COMPUTER");
    if (run.status !== "PAUSED" && run.status !== "WAITING_APPROVAL") {
      throw new AppError(400, "Run is not paused or waiting on approval");
    }
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS)
    // BRA-P0-05 bypass guard: resume must never stand in for the decision. An
    // undecided approval is answered via POST /approvals/:id/decide, which
    // needs approval:decide (fail-closed, also for not-yet-expired-by-cron rows).
    if (await hasOpenApproval(prisma, run.id)) {
      throw new AppError(409, "Run has an undecided approval; decide it via /approvals/:id/decide");
    }
    await assertCostLimitEnforced(req.auth!.tenantId, run.id); // MAL-02: the worker would refuse it

    let started: Awaited<ReturnType<typeof resumeToRunning>> = { from: "PAUSED" };
    let oldOffers = 0;
    try {
      await tenantTx(async (tx) => {
        oldOffers = await endOldCards(tx, req.auth!.tenantId, run.id, "resume");
        started = await resumeToRunning(tx, run.id, req.auth!.tenantId, { rejectIfAlreadyRunning: true, explicit:true });
        await endOldOffer(tx, req.auth!.tenantId, run.id, "resume");
        await holdRunResumes(tx, run.id, req.auth!.tenantId);
        await recordRunConsent(tx, { tenantId: req.auth!.tenantId, runId: run.id }, req.auth!.userId);
        await tx.activityLog.create({
          data: {
            tenantId: req.auth!.tenantId,
            actor: req.auth!.userId,
            action: "run.resume",
            resource: "run",
            resourceId: run.id,
          },
        });
      });
    } catch (err) {
      // Duplicate resume that lost to a concurrent one: same answer as the
      // up-front status check gives a duplicate today (400), nothing written/enqueued.
      if (err instanceof AlreadyRunningError) throw new AppError(400, "Run is not paused or waiting on approval");
      throw err;
    }
    if (oldOffers) wakeAfterClose(req.auth!.tenantId);

    // Only after the CAS won (a lost race threw above): exactly one enqueue. If
    // it fails the run is already committed RUNNING with no job (and /resume would
    // answer 400): put it back where this request found it, but only while the run
    // is still RUNNING (never revives a run /stop, completion or failure moved on).
    try {
      await enqueueRun(run.id);
      await closeRunResumes(run.id, req.auth!.tenantId);
    } catch (err) {
      await tenantTx((tx) => revertRunAfterEnqueueFailure(tx, run.id, req.auth!.tenantId, started.from, started.cleared, started.pause)).catch(() => undefined);
      throw err;
    }

    res.json({ success: true, status: "RUNNING" });
  } catch (err) { next(err); }
});

// POST /api/v1/runs/:id/retry — BRA-P0-04d (ADR-0003).
//
// Restart a run that is stuck (FAILED, or PAUSED with no open approval) under a
// retry QUOTA: `retryCount + 1` is measured against `jobBudget.maxRetries`
// (default 3) with the other budget dimensions, so there is no endless retry.
// Idempotent: the FAILED/PAUSED → RESUMING compare-and-set has exactly one
// winner; a second/concurrent request gets 409 already_retrying and nothing is
// enqueued. A RUNNING run with a stale heartbeat is NOT retried here (409
// run_still_running; stop it first — 04e). An undecided approval is never
// skipped. Dark with JOB_STATE_DUAL_WRITE off (409 retry_disabled): the
// heartbeat and `retry_count` are only maintained with the flag on.
const retryCodes = (status: number, code: string, details?: unknown) => new AppError(status, code, details, code);
class RetryConflict extends Error {
  constructor(readonly found: TransitionOutcome) { super(); }
}
class RetryBudgetRace extends Error {}

/**
 * The offer to go on with another provider belongs to where the run stood. Started again without it, by a retry or a resume, the run ends
 * it: while it is open every step stops at its next turn, and a later yes to its card would bring back where the run stood before.
 * The cards: call it before the run is locked, approvals first, then the run, as on every decision path. Returns how many it closed.
 */
async function endOldCards(tx: Prisma.TransactionClient, tenantId: string, runId: string, by: "retry" | "resume"): Promise<number> {
  let ended = 0;
  const mine = { runId, type: "HANDOFF" as const, status: "PENDING" as const, run: { pipeline: { company: { tenantId } } } };
  for (const { id } of await tx.approval.findMany({ where: mine, select: { id: true }, orderBy: { id: "asc" } })) {
    const { count } = await tx.approval.updateMany({
      where: { ...mine, id }, data: { status: "REJECTED", decidedAt: new Date() },
    });
    if (count !== 1) continue;
    ended++;
    await tx.activityLog.create({ data: { tenantId, actor: "system", action: `approval.closed_by_${by}`, resource: "approval", resourceId: id, details: { runId } } });
  }
  return ended;
}

/** The offer itself: after the run was moved. A `/continue` that lost gives its offer back under the lock of the run (`reopenClaimedHandoff`), so here nothing comes later. */
async function endOldOffer(tx: Prisma.TransactionClient, tenantId: string, runId: string, by: "retry" | "resume"): Promise<void> {
  const { count } = await tx.handoffLedger.updateMany({ where: { tenantId, runId, status: "OPEN" }, data: { status: "CANCELLED", completedAt: new Date() } });
  if (count > 0) await tx.activityLog.create({ data: { tenantId, actor: "system", action: "run.handoff_cancelled", resource: "run", resourceId: runId, details: { reason: by } } });
}

runRouter.post("/:id/retry", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const run = await prisma.run.findUnique({
      where: { id: req.params.id },
      include: {
        pipeline: { include: { company: true } },
        steps: { select: { name: true, stepIndex: true, agentId: true, status: true, promptTokens: true, completionTokens: true } },
      },
    });
    if (!run || run.pipeline.company.tenantId !== tenantId) throw new AppError(404, "Run not found");
    refuseOutside(run);
    if (notTheirComputer(run, req.auth!.userId)) throw new AppError(409, "Only its owner can start a run for a computer again.", undefined, "RUN_HAS_COMPUTER");
    if (!isJobStateDualWriteEnabled()) throw retryCodes(409, "retry_disabled");
    await assertSeat(tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS)
    // Hiyerarşik koşu retry'ı AÇIK (BRA-P0-04j): hiyerarşik yürütücü aynı koşunun önceki COMPLETED
    // delegasyonlarını atlar ve maliyeti onlardan tohumlar (pipeline/hierarchical-resume.ts).

    const cur = currentJobState(run.status, run.state);
    const bucket = jobBucket({
      state: cur,
      status: run.status,
      resultStatus: run.resultStatus,
      heartbeatAt: run.heartbeatAt,
      now: new Date(),
      staleAfterMs: jobStaleAfterMs(),
    });
    if (cur === "RUNNING" && bucket === "stuck") throw retryCodes(409, "run_still_running");
    if (decideResume(cur, "retry") === "already") throw retryCodes(409, "already_retrying");
    if (cur !== "FAILED" && cur !== "PAUSED") throw retryCodes(409, "run_not_retryable");

    // BRA-P0-05: a retry must never stand in for the decision on an approval.
    if (await hasOpenApproval(prisma, run.id)) {
      throw retryCodes(409, "approval_pending", "Run has an undecided approval; decide it via /approvals/:id/decide");
    }

    // BRA-335 PR-3 (R4): the gate measures the figure the runner will start from (rows of the run summed + the recorded total), not the
    // recorded total alone: a retry accepted here must not fall at the first group with "job budget exhausted" and use up an attempt.
    const startUsd = startOfPassUsd(run.costUsd, (await readRunCostSeed(run.id, tenantId)).totalUsd);
    // BRA-209: match governance for token and step limits. A sequential step with the same name still counts.
    const steps = run.steps.filter((step) => !isManagerDispatchRow(step, run.pipeline));
    // SOH-09 b: judge the budget the runner will bind, so a spent digest does not use up an attempt.
    const refusal = digestRunRefusal(run.pipeline, run.jobBudget);
    if (refusal) throw retryCodes(409, refusal.reason, refusal.error);
    const bound = digestRunBudget(run.pipeline.config, run.jobBudget);
    const jobBudget = bound.kind === "bound" ? bound.jobBudget : run.jobBudget;
    const budget = evaluateRetryBudget({ jobBudget, retryCount: run.retryCount, costUsd: startUsd, steps });
    if (!budget.allowed) throw retryCodes(409, "retry_budget_exhausted", { reason: budget.reason, stopped: budget.stopped });

    await assertCostLimitEnforced(tenantId, run.id); // MAL-02: the worker would refuse it, and the attempt would be used up

    const limit = retryLimit(run.jobBudget);
    const tenantScope = { pipeline: { company: { tenantId } } };
    let retryCount = (run.retryCount ?? 0) + 1; // tx içinde GÜNCEL değerle değiştirilir
    // What the undo puts back: as this transaction found the run, not as it was read above.
    const found: { from: JobState; completedAt: Date | null; pause?: string[] } = { from: cur, completedAt: run.completedAt };
    let oldOffers = 0;
    try {
      await tenantTx(async (tx) => {
        oldOffers = await endOldCards(tx, tenantId, run.id, "retry");
        const first = await transitionRun(tx, run.id, "RESUMING", { tenantId, dualWrite: true, onlyIfStatus: ["FAILED", "PAUSED"] });
        if (!first.ok) {
          if (first.reason === "not_found") throw new AppError(404, "Run not found");
          throw new RetryConflict(first); // fresh read no longer FAILED/PAUSED, stopped hard, or lost race
        }
        await endOldOffer(tx, tenantId, run.id, "retry");
        await askForBudget(tx, { tenantId, runId: run.id }, first.from);
        // As in /resume: beside a paused step another one may still be at work.
        found.pause = await leaveToolPause(tx, run.id, tenantId, async (db) => first.from !== "PAUSED" || noStepAtWork(db, run.id, tenantId));
        assertTransitioned(await transitionRun(tx, run.id, "RUNNING", { tenantId, dualWrite: true }), {
          status: 409,
          message: "Run cannot be resumed from its current state",
        });
        Object.assign(found, { from: first.from, ...await endOfLastTry(tx, run.id, tenantId) });
        // Retry accounting + a fresh heartbeat (the old one is stale) in the winner's tx.
        // Koşullu artış: kota kararı CAS öncesi okumaya dayanır; araya başka retry girdiyse
        // sayaç limitin altında kalmazsa artmaz → tx rollback, limit asla aşılmaz.
        const acct = await tx.run.updateMany({
          where: { id: run.id, status: "RUNNING", retryCount: { lt: limit }, ...tenantScope },
          // The end of the last try goes too: a run with one is offered to no computer (executor-worker.ts), so a retry never reached it.
          data: { retryCount: { increment: 1 }, heartbeatAt: new Date(), completedAt: null },
        });
        if (acct.count !== 1) throw new RetryBudgetRace();
        await holdRunResumes(tx, run.id, tenantId);
        // Yanıt/log/iade koşulu için artırılmış GÜNCEL değer (bayat okuma değil).
        const fresh = (await tx.run.findFirst({ where: { id: run.id, ...tenantScope }, select: { retryCount: true } })) as { retryCount: number | null } | null;
        retryCount = fresh?.retryCount ?? retryCount;
        await recordRunConsent(tx, { tenantId, runId: run.id }, req.auth!.userId);
        await tx.activityLog.create({
          data: {
            tenantId,
            actor: req.auth!.userId,
            action: "run.retry",
            resource: "run",
            resourceId: run.id,
            details: { from: first.from, retryCount },
          },
        });
      });
    } catch (err) {
      if (err instanceof RetryConflict) {
        // Only a run that works is being retried. One that a person stopped is not.
        const lost = !err.found.ok && err.found.reason === "lost_race";
        const now = lost ? await prisma.run.findFirst({ where: { id: run.id, ...tenantScope }, select: { status: true, state: true } }) : null;
        const state = now ? currentJobState(now.status, now.state) : "from" in err.found ? err.found.from : null;
        if (state === "RUNNING" || state === "RESUMING") throw retryCodes(409, "already_retrying");
        // Another request moved it and it stands still again (its queue refused): this one may simply be asked again.
        if (lost && (state === "FAILED" || state === "PAUSED")) throw new AppError(409, "Run state changed concurrently; retry", undefined, RUN_NOT_READY);
        throw retryCodes(409, "run_not_retryable");
      }
      if (err instanceof RetryBudgetRace) throw retryCodes(409, "retry_budget_exhausted", { reason: "retry limit reached concurrently", stopped: ["retries"] });
      throw err;
    }
    if (oldOffers) wakeAfterClose(tenantId);

    // Only the CAS winner reaches here: exactly one enqueue. A failed enqueue puts
    // the run back (only while it is still RUNNING) and refunds the retry.
    try {
      await enqueueRun(run.id);
      await closeRunResumes(run.id, req.auth!.tenantId);
    } catch (err) {
      // Geri alma + iade TEK tx'te; iade yalnız retryCount hâlâ bizim artırdığımız değerdeyse (CAS).
      await tenantTx(async (tx) => {
        const reverted = await revertRunAfterEnqueueFailure(tx, run.id, tenantId, found.from, { completedAt: found.completedAt }, found.pause);
        if (!reverted) return;
        await tx.run.updateMany({ where: { id: run.id, status: toLegacyStatus(found.from), retryCount, ...tenantScope }, data: { retryCount: { decrement: 1 } } });
      }).catch(() => undefined);
      throw err;
    }

    res.json({ success: true, status: "RUNNING", retryCount });
  } catch (err) { next(err); }
});

// ─── Cross-model handoff (E3/T5, plan §2.3a/§2.5) ─────────

// POST /api/v1/runs/:id/handoff — request a manual handoff (§2.3a-1).
//
// RUNNING run → flip to PAUSED and open an OPEN ledger with checkpoint=NULL;
// the live agent loop freezes the checkpoint at its next turn boundary
// (claude.ts checkTurnBoundaryInterrupt) and exits gracefully. NON-RUNNING
// run (PAUSED/WAITING_APPROVAL/FAILED) → the ledger copies the frozen
// transcript from run_steps.transcript immediately (no live loop to wait on).
// Either way the operator then calls /continue to pick the takeover provider.
runRouter.post("/:id/handoff", handoffLimiter, async (req, res, next) => {
  try {
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : undefined;

    // Tenant-scope via relation traversal (same lightweight pattern as /steer)
    // — kept include-free so we resolve the active provider/model separately.
    const run = await prisma.run.findFirst({
      where: { id: req.params.id as string, pipeline: { company: { tenantId: req.auth!.tenantId } } },
    });
    if (!run) throw new AppError(404, "Run not found");
    refuseOutside(run);
    if (notTheirComputer(run, req.auth!.userId)) throw new AppError(409, "Only its owner can start a run for a computer again.", undefined, "RUN_HAS_COMPUTER");
    if (!["RUNNING", "PAUSED", "WAITING_APPROVAL", "FAILED"].includes(run.status)) {
      throw new AppError(400, "Run is not in a handoff-able state (already finished or cancelled).");
    }

    // The provider/model that's leaving the run — the run's default AI config.
    // Best-effort: if none resolves we record UNKNOWN rather than block the
    // handoff (the takeover is what matters; fromProvider is audit context).
    let fromProvider: AIProviderType = "ANTHROPIC";
    let fromModel = "unknown";
    try {
      const cfg = await getTenantAIConfig(req.auth!.tenantId);
      fromProvider = cfg.provider;
      fromModel = cfg.model;
    } catch {
      /* leave the audit default — handoff proceeds */
    }

    // Order matters (§2.3a-1/-2): for a RUNNING run we open the ledger FIRST
    // (checkpoint=NULL) while the run is still RUNNING, so createHandoff's
    // isRunning check leaves the checkpoint to the live loop. THEN we PAUSE.
    // The loop's turn-boundary check keys on the OPEN ledger (not status), so
    // it freezes the true checkpoint at the next boundary and exits via
    // HandoffInterrupt. Doing it the other way (PAUSE first) would make
    // createHandoff see a PAUSED run and copy a possibly-stale transcript,
    // racing the live loop's authoritative freeze.
    //
    // For a non-RUNNING run there's no live loop: freezeFromTranscript copies
    // the frozen transcript straight from run_steps.transcript now.
    const wasRunning = run.status === "RUNNING";
    const refuseReviewed = () => tenantTx(tx => refuseHandoffOfReviewedStep(tx, req.auth!.tenantId, run.id));
    if (isOrderedReviewGateEnabled()) await refuseReviewed();
    const ledger = await createHandoff({
      runId: run.id,
      reason: "MANUAL",
      createdBy: req.auth!.userId,
      fromProvider,
      fromModel,
      freezeFromTranscript: !wasRunning,
    });

    if (wasRunning) {
      try {
        // The signatures may have been spent since the check above.
        if (isOrderedReviewGateEnabled()) await refuseReviewed();
        await tenantTx(async (tx) => {
          const o = await transitionRun(tx, run.id, "PAUSED", { tenantId: req.auth!.tenantId, legacyUnchecked: true });
          assertTransitioned(o, { status: 409, message: "Run is no longer running; handoff not started" });
        });
      } catch (err) {
        // The run moved under us (finished / paused by someone else): the OPEN
        // ledger just created must not outlive a handoff that did not start.
        await cancelOpenHandoffForRun(run.id, "pause lost race", req.auth!.userId).catch(() => { /* best-effort */ });
        throw err;
      }
    }

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "run.handoff_requested",
        resource: "run",
        resourceId: run.id,
        details: { handoffId: ledger.id, reason, fromStatus: run.status },
      },
    }).catch(() => { /* audit best-effort */ });

    res.status(201).json({
      success: true,
      handoffId: ledger.id,
      status: wasRunning ? "PAUSED" : run.status,
      checkpointPending: ledger.checkpoint === null,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/runs/:id/continue — claim the run's OPEN handoff for a provider
// and re-enqueue (§2.5). Body: { provider, model?, baseUrl? }.
//
// Gates, in order: tenant-scope (404) → an OPEN ledger exists (400) → the
// target is valid (400: unconfigured cloud provider, or prod keyless-local
// without a baseUrl) → the checkpoint is frozen (claimHandoff 409
// CHECKPOINT_PENDING if the live loop hasn't reached a turn boundary yet; past
// the 120s stale threshold it recovers from run_steps.transcript). On success:
// ledger CLAIMED, run RUNNING, job enqueued — the takeover leg (T6) resumes
// from the checkpoint.
runRouter.post("/:id/continue", handoffLimiter, async (req, res, next) => {
  try {
    const provider = String(req.body?.provider ?? "").trim().toUpperCase() as AIProviderType;
    const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    const baseUrl = typeof req.body?.baseUrl === "string" ? req.body.baseUrl.trim() : undefined;

    const VALID_PROVIDERS: AIProviderType[] = [
      "ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER",
      "DEEPSEEK", "KIMI", "QWEN", "OLLAMA", "LMSTUDIO", "CUSTOM",
    ];
    if (!VALID_PROVIDERS.includes(provider)) {
      throw new AppError(400, `Invalid provider: ${provider || "(empty)"}`);
    }

    const run = await prisma.run.findFirst({
      where: { id: req.params.id as string, pipeline: { company: { tenantId: req.auth!.tenantId } } },
    });
    if (!run) throw new AppError(404, "Run not found");
    refuseOutside(run);
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS)
    if (notTheirComputer(run, req.auth!.userId)) throw new AppError(409, "Only its owner can start a run for a computer again.", undefined, "RUN_HAS_COMPUTER");

    // BRA-P0-05 bypass guard: /handoff + /continue must not flip a run to
    // RUNNING while an approval it is waiting on is still undecided. Checked
    // BEFORE any claim/ledger write so a refusal has no side effect.
    if (await hasOpenApproval(prisma, run.id)) {
      throw new AppError(409, "Run has an undecided approval; decide it via /approvals/:id/decide");
    }

    const ledger = await prisma.handoffLedger.findFirst({
      where: { runId: run.id, status: "OPEN" },
    });
    if (!ledger) {
      throw new AppError(400, "No open handoff to continue. Request a handoff first.");
    }

    // Target validity (B4c) — before we claim, so a bad target 400s cleanly
    // without touching the ledger.
    await assertValidTakeoverTarget(req.auth!.tenantId, provider, baseUrl);
    // MAL-02: a target outside the approved cost limit is refused here, so the handoff stays open for another one.
    await assertCostLimitEnforced(req.auth!.tenantId, run.id, { provider, baseUrl });

    // Resolve the model: caller override → ledger's fromModel is NOT reused
    // (different provider) → provider default. Keep it a real string so the
    // takeover config always has a model.
    const { PROVIDER_DEFAULT_MODELS } = await import("../../services/ai-client");
    const resolvedModel = model || PROVIDER_DEFAULT_MODELS[provider];

    // JOB_STATE_DUAL_WRITE on: decide from the state machine BEFORE claiming, so a
    // finished run is refused (409) with the ledger untouched, and a run that is
    // already RUNNING/RESUMING is "already": claimed as before but NOT enqueued a
    // second time (ADR-0001 table). Off: no state check, legacy behaviour.
    // This up-front read is only a cheap early refusal and may be stale: the
    // binding decision ("already" / illegal) is taken from the in-tx fresh read.
    const dual = isJobStateDualWriteEnabled();
    if (dual) {
      const cur: JobState = currentJobState(run.status, run.state);
      if (decideResume(cur, "retry") === "reject") throw new AppError(409, "Run cannot be continued from its current state");
    }

    // Claim — 409 CHECKPOINT_PENDING while the live loop hasn't frozen the
    // checkpoint (client retries). We persist baseUrl for the takeover leg (T6)
    // by writing it into the ledger's checkpoint-adjacent claim fields via the
    // service; the service records toProvider/toModel, and the takeover reads
    // baseUrl from here.
    let claimed;
    try {
      claimed = await claimHandoff({
        handoffId: ledger.id,
        provider,
        model: resolvedModel,
        baseUrl,
        claimedBy: req.auth!.userId,
      });
    } catch (err) {
      if (err instanceof HandoffClaimError && (err.code === "CHECKPOINT_PENDING" || err.code === "NOT_OPEN")) {
        // CHECKPOINT_PENDING: client retries. NOT_OPEN: a concurrent /continue
        // claimed it first (the up-front OPEN lookup passed, the atomic claim lost).
        throw new AppError(409, err.message);
      }
      throw err;
    }

    let alreadyRunning = false;
    let started: Awaited<ReturnType<typeof resumeToRunning>> = { from: "PAUSED" };
    try {
      started = await tenantTx(async (tx) => {
        const resumed = await resumeToRunning(tx, run.id, req.auth!.tenantId, { rejectIfAlreadyRunning: dual });
        await holdRunResumes(tx, run.id, req.auth!.tenantId);
        await recordRunConsent(tx, { tenantId: req.auth!.tenantId, runId: run.id }, req.auth!.userId);
        return resumed;
      });
    } catch (err) {
      if (err instanceof AlreadyRunningError) {
        alreadyRunning = true; // dual write on only: claimed as before, no second enqueue
      } else {
        // The run did not start (lost CAS / finished meanwhile): give the ledger
        // back so the operator can retry /continue instead of "No open handoff".
        await reopenClaimedHandoff(claimed.id, claimed.claimedAt as Date).catch((e) =>
          logger.warn({ runId: run.id, handoffId: claimed.id, err: e }, "handoff reopen after lost /continue failed"));
        throw err;
      }
    }
    // BRA-P0-02c-3 (flag on): the takeover is done, so a still-PENDING HANDOFF
    // proposal for this run is obsolete — close it (REJECTED, decided_by NULL, closer in
    // metadata.closedBy = "system:continue"; the enum has no CANCELLED and 02c adds no migration). Otherwise a later
    // `decide` on it would act on a run that is already running. Best-effort:
    // `decide`'s run-state guard covers the gap if this write fails.
    if (dual) {
      let offers = 0;
      await tenantTx(async (tx) => {
        const open = (await tx.approval.findMany({
          where: { runId: run.id, type: "HANDOFF", status: "PENDING" },
          select: { id: true, metadata: true },
        })) as Array<{ id: string; metadata: unknown }>;
        for (const a of open) {
          const tenantScope = { pipeline: { company: { tenantId: req.auth!.tenantId } } };
          const closed = await tx.approval.updateMany({
            where: { id: a.id, status: "PENDING", run: tenantScope },
            // decidedBy stays NULL (approvals.decided_by is a FK to users(id); BRA-250); the closer goes to metadata.closedBy.
            data: { status: "REJECTED", decidedAt: new Date() },
          });
          if (closed.count !== 1) continue;
          offers++;
          const prev = a.metadata && typeof a.metadata === "object" && !Array.isArray(a.metadata) ? (a.metadata as Record<string, unknown>) : {};
          await tx.approval.update({ where: { id: a.id, run: tenantScope }, data: { metadata: { ...prev, closedBy: "system:continue" } as never } });
          // Rule #9: the system decision is logged like approval.rejected / approval.expired.
          await tx.activityLog.create({
            data: {
              tenantId: req.auth!.tenantId,
              actor: req.auth!.userId,
              action: "approval.closed_by_continue",
              resource: "approval",
              resourceId: a.id,
              details: { runId: run.id, handoffId: claimed.id },
            },
          });
        }
      }).then(() => { if (offers) wakeAfterClose(req.auth!.tenantId); }).catch((e) =>
        logger.warn({ runId: run.id, err: e }, "close pending HANDOFF approval after /continue failed"));
    }

    if (!alreadyRunning) {
      try {
        await enqueueRun(run.id);
        await closeRunResumes(run.id, req.auth!.tenantId);
      } catch (err) {
        // 02c-3: the run was committed RUNNING and the ledger CLAIMED; without a job
        // neither can be recovered by /resume or /continue. Put the run back to where
        // THIS request found it (only while it is still RUNNING and only if our own
        // transition started it) and, ONLY if that happened, give the ledger back by
        // our own claim token. A run that was already RUNNING / moved on is left alone.
        const reverted = await tenantTx((tx) => revertRunAfterEnqueueFailure(tx, run.id, req.auth!.tenantId, started.from, started.cleared)).catch(() => false);
        if (reverted) {
          await reopenClaimedHandoff(claimed.id, claimed.claimedAt as Date).catch((e) =>
            logger.warn({ runId: run.id, handoffId: claimed.id, err: e }, "handoff reopen after enqueue failure failed"));
        }
        throw err;
      }
    }

    res.json({
      success: true,
      handoffId: claimed.id,
      status: "RUNNING",
      toProvider: provider,
      toModel: resolvedModel,
    });
  } catch (err) { next(err); }
});

// GET /api/v1/runs/:id/handoffs — this run's handoff ledger history, newest
// first (§2.6). Powers the HandoffPanel timeline; tolerant of the
// stepIndex-per-multiple-rows reality (B6.5) — it's a flat ledger list.
runRouter.get("/:id/handoffs", async (req, res, next) => {
  try {
    const run = await prisma.run.findFirst({
      where: { id: req.params.id, pipeline: { company: { tenantId: req.auth!.tenantId } } },
      select: { id: true },
    });
    if (!run) throw new AppError(404, "Run not found");

    const ledgers = await prisma.handoffLedger.findMany({
      where: { runId: run.id },
      orderBy: { createdAt: "desc" },
      select: {
        id: true, runId: true, stepIndex: true, status: true, reason: true,
        fromProvider: true, fromModel: true, toProvider: true, toModel: true,
        contextSummary: true, gitState: true, createdBy: true, claimedBy: true,
        createdAt: true, claimedAt: true, completedAt: true,
        // checkpoint deliberately omitted — it can be large and is not needed
        // for the timeline. The takeover leg reads it server-side.
      },
    });
    res.json({ handoffs: ledgers });
  } catch (err) { next(err); }
});

// GET /api/v1/runs/:id/activity — BRA-P2-05: koşunun olay günlüğü (salt-okur, newest first, imleçli).
// Mantık run/activity.ts'te; yanıtta yalnız {id, action, at, actor?, summary} (ham details YOK).
runRouter.get("/:id/activity", async (req, res, next) => {
  try {
    res.json(await loadRunActivity(prisma, {
      tenantId: req.auth!.tenantId,
      runId: req.params.id as string,
      limitRaw: req.query.limit,
      cursorRaw: req.query.cursor,
    }));
  } catch (err) { next(err); }
});

// GET/POST /api/v1/runs/:id/chat — BRA-UX-API-05: işe bağlı sohbet geçmişi + kullanıcı mesajı (mantık run/chat.ts).
// POST mesajı kaydeder ve canlı koşuya mevcut steer kanalıyla iletir; eylem tetiklemez (onay kapıları aynen).
runRouter.get("/:id/chat", async (req, res, next) => {
  try {
    res.json(await loadChat(prisma, {
      tenantId: req.auth!.tenantId, userId: req.auth!.userId,
      runId: req.params.id as string, limitRaw: req.query.limit, cursorRaw: req.query.cursor,
    }));
  } catch (err) { next(err); }
});
runRouter.patch("/:id/chat/:messageId", chatLimiter, async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    res.json(await editChat(tenantTx, {
      tenantId, userId, runId: req.params.id as string, messageId: req.params.messageId as string, body: req.body,
    }));
  } catch (err) { next(err); }
});
runRouter.post("/:id/chat", chatLimiter, async (req, res, next) => {
  try {
    // tenantTxDb (BRA-204 F2): the chat insert (count + create + steer) is one unit on one tenant-bound connection.
    const out = await postChat(tenantTxDb, { tenantId: req.auth!.tenantId, userId: req.auth!.userId, runId: req.params.id as string, body: req.body });
    res.status(201).json(out);
  } catch (err) { next(err); }
});

// POST /api/v1/runs/:id/steer — queue an operator steering message for a live
// run. The agent loop drains it at the top of its next turn and injects it as
// guidance (Phase 1 HITL — "steer a running agent"). Does not pause the run.
runRouter.post("/:id/steer", async (req, res, next) => {
  try {
    const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
    const targetAgentId = typeof req.body?.targetAgentId === "string" ? req.body.targetAgentId : null;
    if (!content) throw new AppError(400, "content is required");

    const { tenantId, userId } = req.auth!;
    const id = await tenantTx(async (tx) => {
      const run = await lockRunForSteering(tx, tenantId, req.params.id as string);
      if (!run.steerable) throw new AppError(400, "Run is not steerable (already finished)");
      await refuseDuringSignedStep(tx, tenantId, run.id);

      const msg = await tx.steeringMessage.create({
        data: { runId: run.id, kind: "STEER", content: content.slice(0, 4000), targetAgentId, createdBy: userId },
        select: { id: true },
      });
      await tx.activityLog.create({
        data: {
          tenantId, actor: userId, action: "run.steer", resource: "run", resourceId: run.id,
          details: { steeringMessageId: msg.id, targetAgentId },
        },
      });
      return msg.id;
    });

    res.status(201).json({ success: true, id });
  } catch (err) { next(err); }
});

// GET /api/v1/runs/:id/stream — real-time SSE stream (Redis pub/sub).
//
// Replaces the former 3s Postgres polling. Subscribes to the per-run event
// channel and replays the capped backlog after Last-Event-ID. Long gaps can
// require a fresh run snapshot; replay is not an unlimited delivery ledger.
// Events follow the shared RunEvent
// contract from @ai-company-os/core (same shape mobile + CLI consume).
//
// Auth: router-level authMiddleware sets req.auth. Browsers can't set the
// Authorization header on EventSource, so the UI consumes this via a
// fetch + ReadableStream reader (which can send Bearer) rather than
// `new EventSource()`.
runRouter.get("/:id/stream", async (req, res) => {
  const run = await prisma.run
    .findFirst({ where: { id: req.params.id, pipeline: { company: { tenantId: req.auth!.tenantId } } } })
    .catch(() => null);
  if (!run) return res.status(404).json({ error: "Run not found" });
  const runId = run.id;

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (typeof (res as any).flushHeaders === "function") (res as any).flushHeaders();

  const lastEventId = Number(req.headers["last-event-id"] ?? req.query.lastEventId ?? 0) || 0;
  let closed = false;
  let maxSeqAccepted = lastEventId;
  let backpressured = false;
  let pressureEpoch = 0;
  let endRequested = false;
  let drainDeadline: ReturnType<typeof setTimeout> | undefined;
  const sub = redis.duplicate();
  const MAX_PENDING_EVENTS = 250; // same event-count bound as Redis replay
  const MAX_PENDING_BYTES = 1024 * 1024;
  const DRAIN_TIMEOUT_MS = 10_000;
  const outgoing: string[] = [];
  let outgoingBytes = 0;
  const pending: RunEvent[] = [];
  let pendingBytes = 0;

  function cleanup(disconnect = false) {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(drainDeadline);
    res.removeListener("drain", onDrain);
    res.removeListener("close", onClientClose);
    res.removeListener("error", onClientClose);
    req.removeListener("close", onClientClose);
    outgoing.length = 0;
    pending.length = 0;
    outgoingBytes = pendingBytes = 0;
    sub.removeAllListeners("message");
    sub.unsubscribe(runEventChannel(runId)).catch(() => {});
    sub.quit().catch(() => {});
    try {
      if (disconnect) res.destroy();
      else res.end();
    } catch { /* already ended */ }
  }

  function onClientClose() { cleanup(true); }

  function requestEnd() {
    endRequested = true;
    if (!backpressured && outgoing.length === 0) cleanup();
  }

  function sendFrame(frame: string): boolean {
    try {
      // false means this frame was accepted, but later writes must await drain.
      // It is normal for a healthy frame larger than the writable high-water mark.
      if (res.write(frame) === false) {
        pressureEpoch++;
        backpressured = true;
        res.once("drain", onDrain);
        drainDeadline = setTimeout(() => cleanup(true), DRAIN_TIMEOUT_MS);
      }
      return true;
    } catch {
      cleanup(true);
      return false;
    }
  }

  async function onDrain() {
    if (closed || !await stillMember()) return;
    clearTimeout(drainDeadline);
    drainDeadline = undefined;
    backpressured = false;
    while (!closed && !backpressured && outgoing.length > 0) {
      const frame = outgoing.shift()!;
      outgoingBytes -= Buffer.byteLength(frame, "utf8");
      sendFrame(frame);
    }
    if (!closed && endRequested && !backpressured && outgoing.length === 0) cleanup();
    if (!closed && !backpressured && refreshOnDrain) {
      refreshOnDrain = false;
      const final = finishing;
      finishing = false;
      void refreshReceipts(final);
    }
  }

  // Keep only a bounded application queue while the response drains. The
  // response may also retain its one accepted frame; this is not a total RSS
  // cap. On overflow/deadline, reconnect uses the client's last parsed SSE id.
  const writeFrame = (frame: string): boolean => {
    if (closed) return false;
    if (backpressured) {
      const bytes = Buffer.byteLength(frame, "utf8");
      if (outgoing.length >= MAX_PENDING_EVENTS || outgoingBytes + bytes > MAX_PENDING_BYTES) {
        cleanup(true);
        return false;
      }
      outgoing.push(frame);
      outgoingBytes += bytes;
      return true;
    }
    return sendFrame(frame);
  };
  // Named replacement frames never advance the Redis replay cursor.
  // Coalesce reads and take a final snapshot after any in-flight read.
  const includeSession = process.env.RUN_RECEIPT_USAGE === "true" && sessionsEnabled();
  let refreshOnDrain = false;
  const nextSession = sessionChanges();
  const actor = { tenantId: req.auth!.tenantId, userId: req.auth!.userId };
  const signedIn = req.auth!;
  async function stillMember() {
    if (closed) return false;
    try {
      const allowed = await runWithTenant(actor.tenantId, async () => await prisma.run.findFirst({
        where: { id: runId, pipeline: { company: memberCompany(actor) } }, select: { id: true },
      }));
      const ended = await sessionEnded(signedIn)
        || await runWithTenant(actor.tenantId, () => isAccountClosed(actor.tenantId, actor.userId));
      if (allowed && !ended) return !closed;
    } catch { /* revoke the stream on an unavailable membership check */ }
    // Clear the client projection without flushing queued private frames.
    if (!closed && includeSession) {
      try { res.write("event: work-session-usage\ndata: null\n\n"); } catch { /* disconnected */ }
    }
    cleanup(false);
    return false;
  }
  const receiptsEnabled = process.env.RUN_RECEIPT_USAGE === "true";
  const tenantId = req.auth!.tenantId;
  let dirty = false;
  let reading = false;
  let finishing = false;
  let highestRevision = -1;
  let showingUnknown = false;
  let shownBody = "";
  function done() {
    writeFrame("event: done\ndata: {}\n\n");
    requestEnd();
  }
  async function refreshReceipts(final = false) {
    if (closed || endRequested || finishing) return;
    finishing = final;
    if (!receiptsEnabled) {
      if (final) done();
      return;
    }
    if (includeSession && backpressured) { refreshOnDrain = true; return; }
    if (reading) { dirty = true; return; }
    dirty = false;
    reading = true;
    const readEpoch = pressureEpoch;
    const snapshot = await readReceiptUsage(tenantId, runId);
    const session = includeSession ? await readWorkSessionUsage(actor, runId) : null;
    if (!await stillMember()) return;
    reading = false;
    if (closed || endRequested) return;
    if (!final && finishing) {
      finishing = false;
      return refreshReceipts(true);
    }
    if (includeSession) {
      // Never enqueue a private snapshot. Reauthorize after the socket drains.
      if (backpressured) { refreshOnDrain = true; return; }
      if (readEpoch !== pressureEpoch) {
        finishing = false;
        return refreshReceipts(final);
      }
      const replacement = nextSession(session);
      if (replacement !== undefined) {
        writeFrame(`event: work-session-usage\ndata: ${JSON.stringify(replacement)}\n\n`);
      }
    }
    // A failed read clears the display, never the high-water mark. The
    // revision counts receipts only: coverage, match and causes can change at
    // an unchanged one (the run finished, a cost was recorded), so a changed
    // body replaces the frame too. Reads are serialized, so it is the newer one.
    const { revision } = snapshot;
    const body = JSON.stringify(snapshot);
    if (revision === null ? !showingUnknown :
        revision > highestRevision || (revision === highestRevision && (showingUnknown || body !== shownBody))) {
      showingUnknown = revision === null;
      if (revision !== null) highestRevision = revision;
      shownBody = body;
      writeFrame(`event: run-receipts\ndata: ${body}\n\n`);
    }
    if (final && !closed) done();
    else if (dirty && !backpressured) void refreshReceipts();
  }
  const write = (ev: RunEvent) => {
    if (closed || endRequested || finishing || ev.seq <= maxSeqAccepted) return;
    if (!writeFrame(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`)) return;
    maxSeqAccepted = ev.seq;
    if (ev.type === "RUN_COMPLETED" || ev.type === "RUN_FAILED") {
      void refreshReceipts(true);
    } else if (backlogFlushed && (!backpressured || includeSession) && (ev.type === "COST_UPDATE" || ev.type === "RUN_STATUS")) {
      void refreshReceipts();
    }
  };

  // Subscribe FIRST and buffer live messages until the backlog is flushed —
  // avoids both gaps (events published mid-fetch) and duplicates.
  let backlogFlushed = false;
  // Coalesce bursts while keeping the existing byte and event bounds. A
  // Redis callback has no request context, so re-bind the tenant on each check.
  let checking = false;
  async function flushLive() {
    if (checking || !backlogFlushed || closed || endRequested) return;
    checking = true;
    try {
      if (!await stillMember()) return;
      const events = pending.splice(0);
      pendingBytes = 0;
      for (const event of events) write(event);
    } finally { checking = false; }
  }
  sub.on("message", (_ch: string, msg: string) => {
    if (closed || endRequested) return;
    try {
      const size = Buffer.byteLength(msg, "utf8");
      if (pending.length >= MAX_PENDING_EVENTS || pendingBytes + size > MAX_PENDING_BYTES) {
        cleanup(true);
        return;
      }
      pending.push(JSON.parse(msg) as RunEvent);
      pendingBytes += size;
      void flushLive();
    } catch { /* ignore malformed */ }
  });

  // nginx/CDNs idle-timeout silent connections; a comment line every 25s
  // keeps the socket alive (": " prefix = ignored per the EventSource spec).
  const heartbeat = setInterval(async () => {
    if (closed || endRequested || backpressured || !await stillMember()) return;
    void refreshReceipts();
    writeFrame(`: keepalive ${Date.now()}\n\n`);
  }, 25_000);

  req.once("close", onClientClose);
  res.once("close", onClientClose);
  res.once("error", onClientClose);

  try {
    await sub.subscribe(runEventChannel(runId));
    const backlog = await getBufferedRunEvents(runId, lastEventId);
    if (!await stillMember()) return;
    // A run that was started again keeps the end of its earlier try in the buffer. That end is not the end of this one:
    // replaying it would close the stream of a run that is still at work.
    const restarted = backlog.reduce((seq, ev) => ev.type === "RUN_STARTED" ? Math.max(seq, ev.seq) : seq, 0);
    for (const ev of backlog) if (ev.seq > restarted || (ev.type !== "RUN_COMPLETED" && ev.type !== "RUN_FAILED")) write(ev);
    backlogFlushed = true;
    for (const ev of pending.splice(0)) write(ev);
    pendingBytes = 0;

    // Already-terminal run with nothing more coming → close after replay.
    if (!closed && !endRequested && (run.status === "COMPLETED" || run.status === "FAILED" || run.status === "CANCELLED")) {
      void refreshReceipts(true);
    } else if (!finishing) {
      void refreshReceipts();
    }
  } catch (err) {
    logger.warn({ runId, err }, "run stream subscribe failed");
    cleanup();
  }
});

// POST /api/v1/run-steps/:id/rollback
runRouter.post("/steps/:id/rollback", async (req, res, next) => {
  try {
    const step = await prisma.runStep.findUnique({
      // BRA-225: the tenant is part of the read (a foreign step is "not found"); the compare below stays as defence in depth.
      where: { id: req.params.id, ...ownRunStep(req.auth!.tenantId) },
      include: { run: { include: { pipeline: { include: { company: true } } } } },
    });
    if (!step || step.run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Run step not found");
    }

    await prisma.runStep.update({
      where: { id: step.id },
      data: { status: "ROLLED_BACK" },
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "run_step.rollback",
        resource: "run_step",
        resourceId: step.id,
        details: { runId: step.runId },
      },
    });

    res.json({ success: true, status: "ROLLED_BACK" });
  } catch (err) { next(err); }
});

// POST /api/v1/run-steps/:id/rerun — re-execute a failed/rolled-back step
runRouter.post("/steps/:id/rerun", rerunOwned(async (req, res, next) => { // GUV-03: owns the run meanwhile
  try {
    const step = await prisma.runStep.findUnique({
      where: { id: req.params.id, ...ownRunStep(req.auth!.tenantId) }, // BRA-225: tenant in the read
      include: { run: { include: { pipeline: { include: { company: true } } } } },
    });
    if (!step || step.run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Run step not found");
    }
    if (step.status !== "FAILED" && step.status !== "ROLLED_BACK") {
      throw new AppError(400, "Only FAILED or ROLLED_BACK steps can be rerun");
    }
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): a rerun starts work like a run does
    // BIL-02, EK2-04: a rerun asks a model, and nobody approved that this text or command goes to one.
    if (isEffect(step.input) || (executorContractEnabled() && isRemoteExec(step.input))) {
      throw new AppError(409, "A step on a computer is not rerun by itself; start the run again (computer_step_rerun_refused)");
    }
    // EK1-08: only the runner checks a playbook's pins and its whole limit (steps, tokens, time), and a rerun passes it by.
    if (isPlaybookConfig(step.run.pipeline.config)) {
      throw new AppError(409, "A step of a playbook is not rerun by itself; retry the whole run", undefined, "playbook_step_rerun_refused");
    }

    // AJS-09 (MILESTONE_EVIDENCE_GATE, default OFF): only the runner asks a person before a stage; nothing is written here.
    if (stageNeedsApproval(step.run.pipeline.steps, step.stepIndex)) {
      throw new AppError(409, STAGE_NOT_APPROVED, undefined, "stage_approval_requires_retry");
    }

    // MAL-11 w: this row goes back to FAILED or ROLLED_BACK after a rerun, so a second click must not run finished work again.
    // Rolling the finished attempt back opens the rerun again.
    const attempts = { runId: step.runId, stepIndex: step.stepIndex, name: step.name, ...ownRunStep(req.auth!.tenantId) };
    const finished = await prisma.runStep.findFirst({
      where: { ...attempts, status: "COMPLETED", createdAt: { gt: step.createdAt } },
      select: { id: true },
    });
    if (finished) {
      throw new AppError(409, "A later attempt of this step completed; roll that attempt back before a rerun (step_attempt_superseded)");
    }
    // On a run that is going the newer attempt is the run's own: it works, or the run goes on with it. Beside it this one would do the
    // same work a second time.
    const going = !["COMPLETED", "FAILED", "CANCELLED"].includes(step.run.status) && await prisma.runStep.count({
      where: { ...attempts, status: { in: ["PENDING", "RUNNING"] }, createdAt: { gt: step.createdAt } },
    });
    if (going) throw new AppError(409, "A newer attempt of this step is waiting or at work; read it again (step_rerun_conflict)");
    const newest = await prisma.runStep.findFirst({
      where: { ...attempts, createdAt: { gt: step.createdAt } }, orderBy: { createdAt: "desc" }, select: { id: true, status: true, createdAt: true },
    });

    // E3/T5 rerun × handoff guard (B6.3). A rerun resets this step — so a
    // handoff frozen against it must not stay live. A CLAIMED ledger means a
    // takeover is already resuming this run: refuse the rerun (409). An OPEN
    // ledger is stale once we rerun: cancel it so it can't be claimed against a
    // reset step.
    const relatedHandoff = await prisma.handoffLedger.findFirst({
      where: { runId: step.runId, status: { in: ["OPEN", "CLAIMED"] } },
      select: { id: true, status: true },
    });
    if (relatedHandoff?.status === "CLAIMED") {
      throw new AppError(409, "A handoff is already resuming this run — cancel or complete it before rerunning the step.");
    }

    // ONY-05 b (GOVERNANCE_SCOPE_STOP, default OFF): a rerun starts work outside the runner, so it checks the latch itself,
    // before anything is written. Audited, not pushed: the caller gets the answer.
    const { scopeStopRefusal } = await import("../governance/engine");
    const stopped = await scopeStopRefusal(step.runId, req.auth!.tenantId);
    if (stopped) {
      await stopped.report({ push: false, details: { source: "step_rerun", stepId: step.id, userId: req.auth!.userId } });
      throw new AppError(409, `${stopped.reason}; step rerun refused (scope_stop_engaged)`);
    }

    // MAL-02: the runner's check of the approved cost limit, for the same reason and before anything is written.
    await assertCostLimitEnforced(req.auth!.tenantId, step.runId);

    // Import and execute the step
    const { executeStep } = await import("../pipeline/executor");
    const stepDef: { name: string; agentRole: string; order: number; config?: Record<string, unknown> } = {
      name: step.name,
      agentRole: step.name, // Will be resolved from pipeline steps
      order: step.stepIndex,
    };

    // Get the pipeline step definition for agentRole
    const pipeline = step.run.pipeline;
    const pipelineSteps = pipeline.steps as Array<{ name: string; agentRole: string; order: number; config?: Record<string, unknown> }>;
    let matchingStep: (typeof pipelineSteps)[number] | undefined;
    // EKP-08: a named ordered review must survive a rerun even with the gate OFF.
    // Dropping the config would let the step run without its reviewers.
    const ordered = Array.isArray(pipelineSteps) && pipelineSteps.some(hasOrderedReview);
    if (isStepApprovalGateEnabled() || ordered) {
      // BRA-P0-03d fail-closed: kapı açıkken adım KESİN kimlikle (runner'ın global indeksi + ad) bulunmalı;
      // gevşek ad/sıra eşleşmesi başka adımın config'iyle kapıyı atlatabilir. Bulunamazsa rerun reddedilir.
      const id = resolveStepByIdentity<(typeof pipelineSteps)[number]>(pipelineSteps, step.stepIndex, step.name);
      if (!id.ok) {
        throw new AppError(409, "Step cannot be matched to its pipeline definition; rerun refused (step_identity_unresolved)");
      }
      matchingStep = id.step;
    } else {
      matchingStep = pipelineSteps.find((s) => s.name === step.name || s.order === step.stepIndex);
    }
    if (matchingStep) {
      stepDef.agentRole = matchingStep.agentRole;
      // BRA-P0-03d: config YALNIZ kapı açıkken taşınır (kapalıyken rerun prompt'u eskisiyle birebir aynı:
      // executeStep config'i "Step configuration" olarak prompt'a yazar). Taşınmazsa kapı atlanırdı.
      // EKP-08 d: with ORDERED_REVIEW_GATE ON every step of an ordered plan keeps its config: the frozen plan is compared with it.
      if ((isStepApprovalGateEnabled() || hasOrderedReview(matchingStep) || (ordered && isOrderedReviewGateEnabled())) && matchingStep.config !== undefined && matchingStep.config !== null) {
        stepDef.config = matchingStep.config; // false/0/"" dahil: stepRequiresApproval fail-closed gated sayar
      }
    }
    // Kapı açık + gated adım: bitmiş koşuya rerun onay kapısına giremez (FAILED/CANCELLED/COMPLETED →
    // WAITING_APPROVAL geçişi yok); okunur 409. Yolu: /runs/:id/retry (koşuyu kapıyla baştan yürütür).
    if (
      isStepApprovalGateEnabled() &&
      stepRequiresApproval(stepDef.config) &&
      ["COMPLETED", "CANCELLED", "FAILED"].includes(step.run.status)
    ) {
      throw new AppError(409, "Step requires approval and its run is finished; use /runs/:id/retry (step_gate_requires_retry)");
    }

    // A cancelled run is over for good (rerun-stand.ts): nothing is written and no model is asked.
    if (step.run.status === "CANCELLED") {
      throw new AppError(409, "This run was cancelled; start a new run to do the step again", undefined, "step_rerun_run_cancelled");
    }
    // Nobody works on a paused run: the attempt would only wait. Once it is resumed, the run does the step or ends, and a step of a run
    // that ended can be repeated.
    if (step.run.status === "PAUSED") {
      throw new AppError(409, "This run is paused; resume it, then do the step again", undefined, "step_rerun_run_paused");
    }

    // SOH-09 b: the digest ceiling the runner would apply, before the allowance below is read from the run.
    const digestRefusal = await bindDigestCeiling(step.run, req.auth!.tenantId);
    if (digestRefusal) throw new AppError(409, digestRefusal.error);

    // A manual rerun bypasses processRun. Read the same costs before changing the failed row or handoff.
    const costs = await readRunCostSeed(step.runId, req.auth!.tenantId);
    const budget = { spentUsd: startOfPassUsd(step.run.costUsd, costs.totalUsd), counted: costs.counted, activeSteps: 1 };
    if (!stepAllowanceMicros(step.run, budget, step.id, 0)) {
      throw new AppError(409, "Run budget exhausted; step rerun refused");
    }
    // ENT-06 e (RUN_BUDGET_SOURCE): only the newest attempt, and only while the monthly limits have room.
    await admitStepRerun(req.auth!.tenantId, step, budget.spentUsd);

    // MAL-11 w: the executor writes the new attempt on its own row, so this row is RUNNING only while the rerun works (it keeps
    // a second request out) and gets its own state back however the rerun ends. A row left RUNNING would block a later rerun, a
    // tool-loop resume and the final cost of the run. Its old cost also stays in its own month (run-budget.md).
    const ownStep = { id: step.id, ...ownRunStep(req.auth!.tenantId) };
    const resetAt = new Date();
    const putBack = async () => {
      // Only while the row is still as this rerun left it: a rollback or another worker's claim in between stays.
      const { count } = await prisma.runStep.updateMany({
        where: { ...ownStep, status: "RUNNING", startedAt: resetAt },
        data: { status: step.status, error: step.error, startedAt: step.startedAt, completedAt: step.completedAt },
      });
      if (count > 0) return;
      // A rollback changes only the status: that stays, the row's own error and dates come back (they date its old cost).
      const rolledBack = await prisma.runStep.updateMany({
        where: { ...ownStep, status: "ROLLED_BACK", startedAt: resetAt, completedAt: null },
        data: { error: step.error, startedAt: step.startedAt, completedAt: step.completedAt },
      });
      if (rolledBack.count === 0) logger.warn({ stepId: step.id }, "step rerun: the row was changed meanwhile and is not put back");
    };
    // The state read above is part of the write: of two requests at once only one starts.
    const taken = await prisma.runStep.updateMany({
      where: { ...ownStep, status: step.status, startedAt: step.startedAt, completedAt: step.completedAt },
      data: { status: "RUNNING", error: null, startedAt: resetAt, completedAt: null },
    });
    if (taken.count !== 1) throw new AppError(409, "Step changed or is already being rerun; read it again (step_rerun_conflict)");

    let result: Awaited<ReturnType<typeof executeStep>>;
    try {
      // A whole rerun may have run between the reads above and the take, and put the row back as it was: the finished check
      // and the budget are then out of date.
      const meanwhile = await prisma.runStep.findFirst({
        where: { ...attempts, OR: [
          { status: "COMPLETED", createdAt: { gt: step.createdAt } },
          { createdAt: { gt: newest?.createdAt ?? step.createdAt } },
          // Another attempt at work, on a run that is over as well: a newer one, or an older one that a second request took since this one
          // was made (its new row may not be there yet). Asked after the take, so of two requests at least one sees the other.
          { id: { not: step.id }, status: "RUNNING", OR: [{ createdAt: { gt: step.createdAt } }, { startedAt: { gt: step.createdAt } }] },
          // it was already working at the reads and has ended since
          ...(newest ? [{ id: newest.id, status: { not: newest.status } }] : []),
        ] },
        select: { id: true },
      });
      if (meanwhile) throw new AppError(409, "Step was rerun meanwhile; read it again (step_rerun_conflict)");
      // Stale açık handoff yalnız rerun KABUL edildikten sonra iptal edilir (kimlik/kapı 409'ları durum yazmaz).
      if (relatedHandoff?.status === "OPEN") {
        await cancelOpenHandoffForRun(step.runId, "rerun", req.auth!.userId);
      }
      // MAL-11 b: under a team model policy the rerun dispatches only as the run's
      // server-recorded owner, rechecked per model call; a rerun by anyone else (or of an
      // ownerless run) stays unbound and is refused. No body field is read.
      result = await withRunOwnerActor(step.runId, req.auth!.tenantId, () => executeStep(
        step.runId,
        stepDef,
        step.stepIndex,
        step.input,
        undefined,
        { budget, rerunOf: step.id, rerunStand: rerunStand(step.run) },
      ), req.auth!.userId);
    } finally {
      // Never hides the step's own answer or error.
      await putBack().catch((err) => logger.error({ stepId: step.id, err }, "step rerun: the row could not be put back"));
    }
    await addRerunCost(req.auth!.tenantId, step.runId, result, rerunStand(step.run), budget.spentUsd - costs.totalUsd);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "run_step.rerun",
        resource: "run_step",
        resourceId: step.id,
        details: { runId: step.runId, result: result.status },
      },
    });

    res.json(result);
  } catch (err) { next(err); }
}));

// ── BRA-P0-04c: iş makbuzu okuma ucu (dosyanın en sonu; 04b liste rotasıyla çakışmasın) ──
// GET /api/v1/runs/:id/receipt — kiracı kapsamlı; en son makbuz (FAILED → yeniden dene → COMPLETED
// durumunda yeni satır eskisinin önüne geçer). Ham koşu satırı / Company.config dönmez.
runRouter.get("/:id/receipt", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const run = await prisma.run.findFirst({
      where: { id: req.params.id, pipeline: { company: { tenantId } } },
      select: { id: true },
    });
    if (!run) throw new AppError(404, "Run not found");
    const receipt = await prisma.jobReceipt.findFirst({
      where: { runId: run.id, tenantId },
      orderBy: { createdAt: "desc" },
    });
    if (!receipt) {
      res.status(404).json({ error: "receipt_not_found" });
      return;
    }
    // BRA-P1-03-N3: eklemeli, salt-okur türetilmiş bölümler (yol + sayı; veri yoksa null). Var olan alanlar değişmez.
    const { calls, truncated } = await loadCodeSummaryCalls(prisma, run.id, tenantId);
    res.json({ ...toJobReceiptDto(receipt), ...buildReceiptSummaries(run.id, calls, truncated) });
  } catch (err) { next(err); }
});

// ── BRA-UX-API-06: kod işi özeti (diff dosya +/−, test sayıları) — salt-okur, migration yok ──
// GET /api/v1/runs/:id/code-summary — kiracı kapsamlı; yalnız izinli diff/test araçlarının
// `tool_calls` satırlarından okuma anında türetilir. Yanıtta yalnız dosya yolu + sayı vardır
// (diff gövdesi, test çıktısı, dosya içeriği, araç girdisi dönmez). Veri yoksa alan `null`.
runRouter.get("/:id/code-summary", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const run = await prisma.run.findFirst({
      where: { id: req.params.id, pipeline: { company: { tenantId } } },
      select: { id: true },
    });
    if (!run) throw new AppError(404, "Run not found");
    const { calls, truncated } = await loadCodeSummaryCalls(prisma, run.id, tenantId);
    res.json(buildCodeSummary(run.id, calls, new Date(), truncated));
  } catch (err) { next(err); }
});

// ── BRA-P1-06-N2: job owner + insan onaylı teslim (mantık delivery.ts'te) ──
// PATCH /api/v1/runs/:id/owner — body { ownerUserId: string | null }; ADMIN+ ya da mevcut owner.
runRouter.patch("/:id/owner", async (req, res, next) => {
  try {
    const raw = (req.body ?? {}).ownerUserId;
    if (raw !== null && (typeof raw !== "string" || raw.length === 0 || raw.length > 128)) {
      throw new AppError(400, "ownerUserId must be a user id or null");
    }
    const out = await assignRunOwner(req.auth!, req.params.id, raw as string | null);
    res.json(out);
  } catch (err) { next(err); }
});

// POST /api/v1/runs/:id/delivery/approve — yalnız owner ya da ADMIN+; başarılı terminal koşu; bir kez.
runRouter.post("/:id/delivery/approve", async (req, res, next) => {
  try {
    const out = await approveRunDelivery(req.auth!, req.params.id);
    res.json({ success: true, ...out });
  } catch (err) { next(err); }
});

// ── BRA-P0-09b: kanıt paketi (makbuz yanında türetilmiş, salt-okur; migration yok) ──
// GET /api/v1/runs/:id/evidence — makbuz ucuyla aynı kapsam (kiracı + koşu; aynı auth). Ayrı uç seçildi:
// makbuz yanıt anahtar sözleşmesi (receipt-route testi) kilitli, paket ise ayrı `packHash`/sürüm taşır.
// Makbuz yoksa 404 receipt_not_found (paket makbuza bağlıdır). Yalnız yol/sayı/ref döner.
runRouter.get("/:id/evidence", async (req, res, next) => {
  try {
    const found = await loadEvidencePack(prisma, req.params.id, req.auth!.tenantId);
    if (!found) throw new AppError(404, "Run not found");
    if (!found.pack) {
      res.status(404).json({ error: "receipt_not_found" });
      return;
    }
    res.json(found.pack);
  } catch (err) { next(err); }
});
