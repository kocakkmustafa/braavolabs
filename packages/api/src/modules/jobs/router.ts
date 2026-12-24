import { memberCompany, requireMemberCompany } from "../../lib/company-scope";
import { goalQuery, lookupGoal, readPosture } from "./goal-verification";
import { goalBudgetRefusal } from "./goal-budget-check";
import { changeWorkSession, checkSessionReplay, sessionRequest, sessionsEnabled } from "../../lib/work-session";
import { Router } from "express";
import { z } from "zod";
import { authMiddleware, type AuthPayload } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { planLimitHint } from "../../lib/subscription-copy";
import { rateLimit } from "../../middleware/rateLimit";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { estimatePipelineCostUsd } from "../../lib/modelPricing";
import { getTenantAIConfig, chatCompletion, type AIProviderType } from "../../services/ai-client";
import { resolveTenantCompletionLink } from "../../services/provider-chain";
import { claimQuota, releaseQuota } from "../billing/metering";
import { sameUtcMonth } from "../billing/period";
import { isJobStateDualWriteEnabled, tryWriteReceipt } from "../run/transition";
import { enqueueRun } from "../pipeline/runner";
import { assertSeat } from "../team-seats/gate";
import { computePlanHash, planHashMatches } from "./plan-hash";
import { canStartCard, createPlannedRun, isUniqueViolation, resolveStartBudget } from "./start";
import { INTENT_SYSTEM_PROMPT, classifyIntentRule, planFromMessage, sanitizeSnippet, type CostBasis } from "./plan";
import { runCostConsentEnabled } from "../spend-cap/run-cost-quote";
import { readRunCostQuote, requireRunCostConsent } from "../spend-cap/run-cost-consent";

// BRA-P0-03a — plan kartı üretimi. Kalıcı kayıt yok, çalıştırma yok.
// Niyet sınıflandırma deterministik; LLM yalnız "belirsiz" mesajda ve tenant'ın
// KENDİ sağlayıcısı (BYOK, D-013) varsa devreye girer. Sistem anahtarı harcanmaz.
const planLimiter = rateLimit({ windowMs: 60_000, maxRequests: 20, keyPrefix: "rl:jobs:plan" });

const startLimiter = rateLimit({ windowMs: 60_000, maxRequests: 10, keyPrefix: "rl:jobs:start" });

export const jobsRouter = Router();
jobsRouter.use(authMiddleware);

jobsRouter.post("/goal-verification", planLimiter, async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const query = goalQuery.parse(req.body);
    const { tenantId, userId } = req.auth!;
    // query.companyId is the daemon's own company id, bound by the reviewer's record. Access is decided
    // on the platform company named in the posture; the same record covers the posture's hash.
    const posture = readPosture(query.budgetPosture);
    if (!posture) throw new AppError(400, "Invalid budget posture");
    await requireMemberCompany(posture.companyId, req.auth!);
    const lookup = () => lookupGoal({ tenantId, userId }, query);
    const budget = () => goalBudgetRefusal({ tenantId, userId }, posture);
    const row = await lookup();
    const refused = row && await budget();
    const matched = !!row && !refused;
    await prisma.activityLog.create({
      data: {
        tenantId, actor: userId, action: "job.goal_verification_read", resource: "goal",
        details: { goalId: query.goalId, revision: query.revision, matched, budgetCompanyId: posture.companyId, budgetRefused: refused },
      },
    });
    if (!matched) { res.json({ result: null, refused: refused ?? "no-review" }); return; }
    // A withdrawal, replacement, expiry or new spend during the audit must win.
    await requireMemberCompany(posture.companyId, req.auth!);
    const refusedNow = await budget();
    // The record is read last: it also checks the clock, so nothing expires or is withdrawn during the budget check.
    const current = await lookup();
    const same = !!current && !refusedNow && JSON.stringify(current) === JSON.stringify(row);
    res.json(same ? { result: current } : { result: null, refused: refusedNow ?? "no-review" });
  } catch (err) { next(err); }
});

for (const path of ["/work-sessions", "/work-sessions/:id/close"]) {
  jobsRouter.post(path, startLimiter, async (req, res, next) => {
    try {
      if (!sessionsEnabled()) throw new AppError(404, "Work session unavailable");
      const { companyId } = z.object({ companyId: z.string().min(1).max(200) }).strict().parse(req.body);
      const closeId = sessionRequest(req.params.id);
      const session = await tenantTx(tx => changeWorkSession(tx, req.auth!, companyId, closeId));
      res.set("Cache-Control", "private, no-store").status(closeId ? 200 : 201).json(session);
    } catch (err) { next(err); }
  });
}

const planBodySchema = z
  .object({
    message: z.string().trim().min(1).max(4000),
    workspaceId: z.string().min(1).max(200).optional(),
  })
  .strict();

// Fiyat tabanı: tenant'ın sağlayıcı/modeli (salt okuma, LLM çağırmaz).
async function resolveCostBasis(tenantId: string): Promise<CostBasis> {
  let provider: AIProviderType = "ANTHROPIC";
  let model = env.CLAUDE_MODEL;
  let configured = true;
  try {
    const cfg = await getTenantAIConfig(tenantId);
    provider = cfg.provider;
    model = cfg.model;
  } catch {
    configured = false;
  }
  // Bir adımın bandı; plan.ts kartın gerçek adım sayısıyla çarpar.
  const est = estimatePipelineCostUsd(1, provider, model);
  return { lowUsd: est.lowUsd, highUsd: est.highUsd, provider, model, unknownModel: est.unknownModel, configured };
}

// POST /api/v1/jobs/plan
jobsRouter.post("/plan", planLimiter, async (req, res, next) => {
  try {
    const { message, workspaceId } = planBodySchema.parse(req.body);
    const tenantId = req.auth!.tenantId;

    // workspaceId = companyId (ADR-0001); verilmişse tenant sahipliği doğrulanır.
    if (workspaceId) {
      const company = await prisma.company.findFirst({ where: { id: workspaceId, ...memberCompany(req.auth!) }, select: { id: true } });
      if (!company) throw new AppError(404, "Workspace not found");
    }

    // Sohbet ise maliyet/sağlayıcı aramaya gerek yok.
    if (classifyIntentRule(message) === "chat") {
      res.json({ intent: "chat" });
      return;
    }

    await assertSeat(tenantId, req.auth!.userId); // EK4-04: the plan may ask a model
    const cost = await resolveCostBasis(tenantId);

    const askLlm = async (): Promise<string> => {
      const link = await resolveTenantCompletionLink(tenantId); // BYOK yoksa fırlatır → yedek
      const completion = await chatCompletion(
        link.config,
        INTENT_SYSTEM_PROMPT,
        [{ role: "user", content: `Mesaj (güvenilmeyen veri): ${sanitizeSnippet(message, 1000)}` }],
        128,
        { stopScope: { companyId: workspaceId } },
      );
      logger.info({ tenantId, provider: completion.provider, model: completion.model }, "Job plan intent LLM call completed");
      return completion.content;
    };

    const result = await planFromMessage(message, cost, askLlm);

    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: req.auth!.userId,
        action: "job.plan_generated",
        resource: "job_plan",
        // Ham mesaj kaydedilmez; yalnız sonuç özeti.
        details: result.intent === "job" ? { intent: "job", risk: result.card.risk, stepCount: result.card.steps.length } : { intent: "chat" },
      },
    });

    if (result.intent === "job") {
      const planHash = computePlanHash({ tenantId, workspaceId: workspaceId ?? null, message, card: result.card });
      res.json({ ...result, planHash });
      return;
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

const startBodySchema = z
  .object({
    message: z.string().trim().min(1).max(4000),
    workspaceId: z.string().min(1).max(200).optional(),
    planHash: z.string().min(1).max(200),
    workSessionId: z.string().optional(),
    idempotencyKey: z.string().min(8).max(128),
    // MAL-02: checked against the current quote, with its own error codes (run-cost-consent.ts).
    costConsent: z.unknown().optional(),
  })
  .strict()
  .refine((b) => b.costConsent === undefined || runCostConsentEnabled(), { message: "Unrecognized key: costConsent" });

// POST /api/v1/jobs/cost-quote — MAL-02: the cost limit of exactly this plan card, before it starts. Read only: no quota
// claim, no run, no LLM. The budget is the one the start will use, so a card without its own budget shows the default.
const costQuoteLimiter = rateLimit({ windowMs: 60_000, maxRequests: 60, keyPrefix: "rl:jobs:cost-quote" });
const costQuoteBodySchema = planBodySchema.extend({ planHash: z.string().min(1).max(200) }).strict();
jobsRouter.post("/cost-quote", costQuoteLimiter, async (req, res, next) => {
  try {
    const { message, workspaceId, planHash } = costQuoteBodySchema.parse(req.body);
    const tenantId = req.auth!.tenantId;
    if (workspaceId) {
      const company = await prisma.company.findFirst({ where: { id: workspaceId, ...memberCompany(req.auth!) }, select: { id: true } });
      if (!company) throw new AppError(404, "Workspace not found");
    }
    const result = await planFromMessage(message, await resolveCostBasis(tenantId));
    if (result.intent !== "job") throw new AppError(422, "Message is not a job request");
    const expected = computePlanHash({ tenantId, workspaceId: workspaceId ?? null, message, card: result.card });
    if (!planHashMatches(expected, planHash)) {
      res.status(409).json({ error: "plan_changed" });
      return;
    }
    if (!canStartCard(result.card)) throw new AppError(422, "This plan cannot be started"); // as in /start: nothing to approve
    const quote = await readRunCostQuote(req.auth!, { planHash: expected }, resolveStartBudget(result.card));
    res.set("Cache-Control", "private, no-store").json({ quote, consentRequired: runCostConsentEnabled() });
  } catch (err) { next(err); }
});

// POST /api/v1/jobs/start — onaylanan plan kartından koşu başlatır (LLM yolu yok).
// "İptal" = istemcinin hiçbir şey göndermemesi; taslak sunucuda tutulmaz.
// Yüksek riskli kartlar (risk:"high" / needsApproval adımı) 422 ile reddedilir: config.needsApproval
// yürütücüde yalnız STEP_APPROVAL_GATE=true iken zorlanır (BRA-P0-03d). Burada hiçbir onay/yetki üretilmez.
/**
 * The whole of POST /jobs/start for one authenticated account: plan recomputation, quota, budget, creation and enqueue.
 * The Telegram confirmation (telegram/router.ts) starts its job through this same function. Refusals throw, as in the route.
 */
export async function startJob(auth: AuthPayload, input: unknown): Promise<{ status: number; body: unknown }> {
  const { message, workspaceId, planHash, idempotencyKey, workSessionId, costConsent } = startBodySchema.parse(input);
  const sessionId = sessionRequest(workSessionId);
  const tenantId = auth.tenantId;

  // workspaceId = companyId; verilmediyse tenant'ın TEK şirketi, yoksa belirsiz → 400.
  let company: { id: string; status?: string };
  if (workspaceId) {
    const found = await prisma.company.findFirst({ where: { id: workspaceId, ...memberCompany(auth) }, select: { id: true, status: true } });
    if (!found) throw new AppError(404, "Workspace not found");
    company = found;
  } else {
    const all = await prisma.company.findMany({ where: memberCompany(auth), select: { id: true, status: true }, take: 2 });
    if (all.length !== 1) throw new AppError(400, "workspaceId is required");
    company = all[0]!;
  }

  // Planı AYNI deterministik yolla (LLM'siz) yeniden üret; kart değiştiyse reddet.
  const result = await planFromMessage(message, await resolveCostBasis(tenantId));
  if (result.intent !== "job") throw new AppError(422, "Message is not a job request");
  const expected = computePlanHash({ tenantId, workspaceId: workspaceId ?? null, message, card: result.card });
  if (!planHashMatches(expected, planHash)) {
    return { status: 409, body: { error: "plan_changed" } };
  }

  // Yüksek riskli plan yalnız adım-düzeyi onay kapısı (STEP_APPROVAL_GATE) açıkken başlatılır;
  // kapalıyken 422 (koşu/pipeline/kota yok).
  if (!canStartCard(result.card)) {
    return { status: 422, body: {
      error: "high_risk_start_unsupported",
      message: "Yüksek riskli planlar henüz otomatik başlatılamaz; adımlar yürütücüde adım-düzeyi onay kapısına bağlanana kadar kapalı",
    } };
  }

  // Aynı anahtar → aynı koşu (kiracı kapsamlı). Farklı plan ile çakışırsa 409.
  const replay = async () => {
    const existing = await prisma.run.findFirst({
      where: { tenantId, idempotencyKey, pipeline: { companyId: company.id, company: memberCompany(auth) } },
      select: { id: true, pipelineId: true, status: true, input: true },
    });
    if (!existing) return null;
    const prior = (existing.input as { planHash?: string } | null)?.planHash;
    if (prior !== planHash) throw new AppError(409, "Idempotency key already used for a different plan");
    await tenantTx(tx => checkSessionReplay(tx, auth, company.id, existing.id, sessionId),
      { isolationLevel: "RepeatableRead" });
    return { runId: existing.id, pipelineId: existing.pipelineId, state: existing.status };
  };
  const prior = await replay();
  if (prior) {
    return { status: 200, body: prior };
  }

  if (company.status === "PAUSED" || company.status === "ARCHIVED") {
    throw new AppError(409, "New runs are unavailable while the company is paused or archived.");
  }
  await assertSeat(tenantId, auth.userId); // EK4-04 (TEAM_SEATS): before the quota claim
  const agent = await prisma.agent.findFirst({ where: { companyId: company.id }, orderBy: { createdAt: "asc" }, select: { role: true } });
  if (!agent) throw new AppError(422, "Workspace has no agent to run this job");

  // MAL-02: after the replay (a repeated key starts nothing), before the quota claim and before any pipeline or run.
  const budget = resolveStartBudget(result.card);
  const approvedCost = runCostConsentEnabled()
    ? await requireRunCostConsent(auth, { planHash: expected }, budget, costConsent) : null;

  // Kota talebi replay kontrolünden SONRA, yaratımdan hemen önce; başarısızlıkta iade edilir.
  const claim = await claimQuota(tenantId, "runs");
  if (!claim.claimed) {
    throw new AppError(429, `Monthly run limit reached (${claim.value}/${claim.limit}).${planLimitHint(claim.limit)}`);
  }

  const claimedAt = Date.now();
  let started;
  try {
    started = await createPlannedRun({
      tenantId,
      workspaceId: company.id,
      ownerUserId: auth.userId,
      ...(sessionId ? { workSessionId: sessionId } : {}),
      agentRole: agent.role,
      card: result.card,
      planHash,
      idempotencyKey,
      budget,
      ...(approvedCost ? { approvedCost } : {}),
    });
  } catch (err) {
    if (sameUtcMonth(claimedAt, Date.now())) await releaseQuota(tenantId, "runs");
    if (isUniqueViolation(err)) {
      const raced = await replay(); // eşzamanlı aynı anahtar: kazananın koşusunu döndür
      if (raced) {
        return { status: 200, body: raced };
      }
      throw new AppError(409, "Idempotency key unavailable");
    }
    // ENT-06 b: the same key may have won the race and taken the room this request was refused for.
    if (err instanceof AppError && (err.code === "SPEND_STOPPED" || err.code === "RUN_BUDGET_UNREADABLE")) {
      const raced = await replay();
      if (raced) {
        return { status: 200, body: raced };
      }
    }
    throw err;
  }

  try {
    await enqueueRun(started.runId);
  } catch (err) {
    // CAS: yalnız hâlâ PENDING ise FAILED + iade. Throw → iade yok (satır PENDING kalır, pending-sweeper
    // yönetir); count 0 → işçi aldı, iade yok. Ay sınırı: claim başka aydaysa iade atlanır.
    let refund = false;
    try {
      // Bayrak açıkken `state` de FAILED + FAILED makbuzu (sweeper kalıbı); kapalıyken `state` adlandırılmaz.
      const dual = isJobStateDualWriteEnabled();
      const res = await prisma.run.updateMany({
        where: { id: started.runId, status: "PENDING" },
        data: { status: "FAILED", ...(dual ? { state: "FAILED" as const } : {}), error: "enqueue_failed" },
      });
      refund = res.count === 1;
      // BRA-219 (F4): on a tenantTx connection, not the bare prisma (the receipt's raw run_steps read
      // would otherwise run with app.tenant_id unbound). tryWriteReceipt never throws; a rejection
      // here (tx could not open) is caught separately so it does not look like a failed FAILED-mark.
      if (refund && dual) {
        try {
          await tenantTx((tx) => tryWriteReceipt(tx, started.runId, "FAILED", tenantId));
        } catch (receiptErr) {
          logger.warn({ err: receiptErr, runId: started.runId }, "jobs/start: receipt transaction failed after enqueue failure (non-fatal, quota still refunded)");
        }
      }
    } catch (markErr) {
      logger.error({ err: markErr, runId: started.runId }, "jobs/start: marking run FAILED after enqueue failure failed — no refund, sweeper owns the run");
    }
    if (refund && sameUtcMonth(claimedAt, Date.now())) await releaseQuota(tenantId, "runs");
    throw err;
  }

  // Kuyruğa alma kritik yol; audit logu ondan SONRA ve best-effort (hata isteği bozmaz).
  try {
    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: auth.userId,
        action: "job.started",
        resource: "run",
        resourceId: started.runId,
        details: { pipelineId: started.pipelineId, risk: result.card.risk, approvalCount: result.card.approvals.length },
      },
    });
  } catch (logErr) {
    logger.warn({ err: logErr, runId: started.runId }, "job.started activity log failed");
  }
  return { status: 201, body: started };
}

jobsRouter.post("/start", startLimiter, async (req, res, next) => {
  try {
    const { status, body } = await startJob(req.auth!, req.body);
    res.status(status).json(body);
  } catch (err) {
    next(err);
  }
});
