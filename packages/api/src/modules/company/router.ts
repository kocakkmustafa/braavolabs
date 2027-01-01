import { paidOnce } from "../../middleware/paid-once";
import { NEW_AGENT_MODEL } from "../../lib/retired-models";
import { assertSeat } from "../team-seats/gate";
import { teamDefaults } from "./team-defaults";
import { assertNotOwnReviewerInCompany } from "../pipeline/reviewer-choice";
import { Router } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { revokeKnowledgeCompany } from "../memory/knowledge-selection-hooks";
import { logger } from "../../lib/logger";
import { LIST_TAKE, capRows } from "../../lib/list-cap";
import { requireMemberCompany } from "../../lib/company-scope";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { PLAN_LIMITS, MODEL_MODES, type ModelMode } from "@ai-company-os/core";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AgentConfig } from "../agent/nl-editor";
import { previewNaturalLanguageEdit } from "../agent/nl-edit-preview";
import {
  startBuildSession,
  continueBuildSession,
  confirmBuild,
  getSession,
} from "./builder";
import { updateAgentWithHistory } from "./agent-update";
import { composeAgent, ComposedAgentSchema } from "../agent/composer";
import { sanitizeComposedDraft } from "../agent/compose-draft";
import { assertCompanyCapacity } from "./company-capacity";
import { createAgentGuarded, precheckAgentCapacity } from "./agent-capacity";
import { createComposedAgentOnce } from "./agent-compose-once";
import { filterAgentTools, guardAgentTools } from "../agent/tool-policy";
import { seedCreatorAsOwner } from "./owner-seed";
import { companyMembersRouter } from "./members";
import { getEffectivePlan } from "../billing/entitlement-ledger.service";
import { toPublicCompany } from "./redact";
import { companyCreateConfig } from "./create-config";
import { REASONING_EFFORTS, type ReasoningEffort } from "../../services/reasoning-effort";
import { configSwap } from "./config-swap";
import { buildModelsOverview } from "./models-overview";
import { assertCompanyModeChange, assertModelChange, buildModelOptions, loadModelAuthority, modelAuthorityEnabled } from "./model-authority";
import { assertAgentReader, keepReader, loadReaderScope, readerModels, secondReadEnabled } from "../pipeline/second-read-choice";
import { buildCompanySummary } from "./summary";
import { buildProjectBudget } from "./budget-projects";
import { budgetLedger } from "./budget-ledger";
import { loadCompanyActivity } from "./activity";
import { BUDGET_CONFIG_KEY, parseMonthlyBudget, validateBudgetInput } from "./budget";
import {
  applyCompanyModeSettings,
  extractModeSettings,
  validateCompanyModeSettingsInput,
  validateModelModeConfigInput,
} from "./model-mode-settings";

export const companyRouter = Router();
companyRouter.use(authMiddleware);

async function requireCompanyMember(companyId: string, { tenantId, userId }: { tenantId: string; userId: string }) {
  const membership = await prisma.companyMember.findFirst({
    where: { companyId, tenantId, userId, company: { tenantId } },
    select: { id: true },
  });
  if (!membership) throw new AppError(404, "Company not found");
}

// A tenant session can outlive company membership. Cover both route parameter names.
for (const name of ["id", "companyId"]) {
  companyRouter.param(name, async (req, _res, next, companyId: string) => {
    try {
      await requireCompanyMember(companyId, req.auth!);
      next();
    } catch (err) { next(err); }
  });
}
companyRouter.use("/:id/members", companyMembersRouter);
companyRouter.get("/:id/team-defaults", teamDefaults);
companyRouter.put("/:id/team-defaults", requirePermission("billing:budget"), teamDefaults);

// Expensive: freeform builder triggers Claude clarification loop (expensive tokens).
const buildStartLimiter = rateLimit({ windowMs: 60_000, maxRequests: 5, keyPrefix: "rl:company:build" });
const buildAnswerLimiter = rateLimit({ windowMs: 60_000, maxRequests: 20, keyPrefix: "rl:company:build:answer" });
// Composer: one LLM round-trip per call, cheaper than build but still costs tokens.
const agentComposeLimiter = rateLimit({ windowMs: 60_000, maxRequests: 10, keyPrefix: "rl:agent:compose" });
// Confirm LLM çağırmaz; ucuz tenant-bazlı sınır. LLM limiter'dan AYRI örnek (draft'ı etkilemez).
export const AGENT_COMPOSE_CONFIRM_MAX_PER_MIN = 30;
const agentComposeConfirmLimiter = rateLimit({ windowMs: 60_000, maxRequests: AGENT_COMPOSE_CONFIRM_MAX_PER_MIN, keyPrefix: "rl:agent:compose-confirm" });

const createSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(100).regex(/^[a-z0-9-]+$/),
  description: z.string().optional(),
  primitives: z.array(z.enum([
    "ACQUISITION", "SALES", "DELIVERY", "CONTENT",
    "OPERATIONS", "FINANCE", "ANALYTICS", "MEMORY", "GOVERNANCE",
  ])).min(1),
  config: z.record(z.string(), z.unknown()).optional(),
});

const updateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

// GET /api/v1/companies — list companies for tenant
companyRouter.get("/", async (req, res, next) => {
  try {
    const companies = await prisma.company.findMany({
      where: { tenantId: req.auth!.tenantId, members: { some: { tenantId: req.auth!.tenantId, userId: req.auth!.userId } } },
      orderBy: { createdAt: "desc" },
      include: {
        _count: {
          select: { agents: true, pipelines: true },
        },
      },
      take: LIST_TAKE,
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "company.list",
        resource: "company",
      },
    });

    res.json(capRows(res, companies).map((c) => toPublicCompany(c)));
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id
companyRouter.get("/:id", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
      include: { agents: true, pipelines: true },
    });
    if (!company) throw new AppError(404, "Company not found");
    // KOD-10: absent while the switch is off, so the web offers no choice that nothing would keep.
    res.json({ ...toPublicCompany(company), ...(secondReadEnabled() ? { secondRead: true } : {}) });
  } catch (err) { next(err); }
});

// POST /api/v1/companies
companyRouter.post("/", async (req, res, next) => {
  try {
    const data = createSchema.parse(req.body);
    const tenantId = req.auth!.tenantId;

    // BRA-P0-06a-2: oluşturmada gelen kip anahtarları da PATCH /:id/model-mode ile aynı kuralla doğrulanır.
    const modeKeys = extractModeSettings(data.config);
    if (modeKeys) {
      const v = validateCompanyModeSettingsInput(modeKeys);
      if (!v.ok) throw new AppError(400, v.error);
    }

    const company = await tenantTx(async (tx) => {
      await assertCompanyCapacity(tx, tenantId);
      const created = await tx.company.create({
        // ENT-07 c: server-owned keys (webhookSecret, intakeSources, providerSignatures) are never seeded here.
        data: { ...data, config: companyCreateConfig(data.config) as any, tenantId },
      });
      await seedCreatorAsOwner(tx, { tenantId, companyId: created.id, userId: req.auth!.userId });
      await tx.activityLog.create({
        data: {
          tenantId,
          actor: req.auth!.userId,
          action: "company.create",
          resource: "company",
          resourceId: created.id,
          details: { name: created.name, slug: created.slug },
        },
      });
      return created;
    });

    logger.info({ companyId: company.id }, "Company created");
    res.status(201).json(toPublicCompany(company));
  } catch (err) { next(err); }
});

// PATCH /api/v1/companies/:id
companyRouter.patch("/:id", async (req, res, next) => {
  try {
    const data = updateSchema.parse(req.body);

    // MED-1 fix: config write allowlist. The previous schema accepted
    // `z.record(z.unknown())`, letting a tenant PATCH `webhookSecret`
    // (and pick a known value before publishing as a blueprint — see
    // HIGH-3) or any internal flag like `_quarantined`. Now we accept
    // only the keys a user is supposed to manage. Other keys are
    // silently dropped — better than 400ing on legacy clients.
    const USER_WRITABLE_CONFIG_KEYS = new Set([
      "niche",
      "targetAudience",
      "channels",
      "companyType",
      "brand_voice",
      "icp",
      "kpi",
      "budget",
      "work_mode",
      "use_cases",
    ]);

    let sanitizedData: typeof data = data;
    if (data.config && typeof data.config === "object") {
      const filteredConfig: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(data.config as Record<string, unknown>)) {
        if (USER_WRITABLE_CONFIG_KEYS.has(k)) filteredConfig[k] = v;
      }
      sanitizedData = { ...data, config: filteredConfig };
    }

    const tenantId = req.auth!.tenantId;

    // Channel enforcement — `config.channels` must be a subset of the
    // tenant's plan-allowed channels. Onboarding hard-codes the right
    // list, but a Free user PATCHing this endpoint directly could
    // otherwise add `instagram` / `youtube` and use paid features.
    // NOT: Denetim BİRLEŞİK config üzerinde yapılır (eski kodla aynı): mevcut config'te plan dışı
    // kanal kalmışsa ilgisiz bir yama da 403 alır — bilinçli, davranış korunur.
    // Plan/izinli küme ilk ihtiyaçta bir kez hesaplanır; yeniden denemelerde tekrar sorgulanmaz.
    let planCache: { plan: string; allowed: Set<string> } | undefined;
    const enforceChannels = async (cfg: unknown) => {
      if (cfg && typeof cfg === "object" && "channels" in cfg) {
        const proposedChannels = (cfg as Record<string, unknown>).channels;
        if (Array.isArray(proposedChannels)) {
          if (!planCache) {
            const tenant = await prisma.tenant.findUnique({
              where: { id: tenantId },
              select: { plan: true },
            });
            const p = await getEffectivePlan(tenantId, tenant?.plan);
            planCache = { plan: p, allowed: new Set<string>(PLAN_LIMITS[p].channels) };
          }
          const { plan, allowed } = planCache;
          const denied = proposedChannels.filter(
            (c) => typeof c !== "string" || !allowed.has(c),
          );
          if (denied.length > 0) {
            throw new AppError(
              403,
              `Plan "${plan}" does not allow channels: ${denied.join(", ")}. Allowed: ${[...allowed].join(", ")}.`,
            );
          }
        }
      }
    };

    const logUpdate = () => prisma.activityLog.create({
      data: {
        tenantId,
        actor: req.auth!.userId,
        action: "company.update",
        resource: "company",
        resourceId: req.params.id,
      },
    });

    // config yazımı: oku-birleştir-yaz, configSwap iyimser kilidiyle (bütçe/kip uçlarıyla aynı kalıp).
    // Eşzamanlı bir yazım config'in başka anahtarını değiştirirse updateMany count 0 döner ve yeniden denenir.
    if (sanitizedData.config && typeof sanitizedData.config === "object") {
      for (let attempt = 0; attempt < 3; attempt++) {
        const existing = await prisma.company.findFirst({
          where: { id: req.params.id, tenantId },
          select: { config: true, updatedAt: true },
        });
        if (!existing) throw new AppError(404, "Company not found");
        const merged: Record<string, unknown> =
          existing.config && typeof existing.config === "object" && !Array.isArray(existing.config)
            ? { ...(existing.config as Record<string, unknown>) } : {};
        for (const [k, v] of Object.entries(sanitizedData.config as Record<string, unknown>)) {
          merged[k] = v;
        }
        await enforceChannels(merged);
        const swap = configSwap({ id: req.params.id, tenantId, ...existing }, merged);
        const result = await prisma.company.updateMany({ where: swap.where, data: { ...sanitizedData, ...swap.data } });
        if (result.count === 0) continue;
        await logUpdate();
        res.json({ success: true });
        return;
      }
      throw new AppError(409, "Company was modified concurrently; retry");
    }

    const company = await prisma.company.updateMany({
      where: { id: req.params.id, tenantId },
      data: { ...sanitizedData, config: sanitizedData.config as any },
    });
    if (company.count === 0) throw new AppError(404, "Company not found");

    await logUpdate();

    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /api/v1/companies/:id/pause
companyRouter.post("/:id/pause", async (req, res, next) => {
  try {
    const result = await prisma.company.updateMany({
      where: { id: req.params.id, tenantId: req.auth!.tenantId, status: "ACTIVE" },
      data: { status: "PAUSED" },
    });
    if (result.count === 0) throw new AppError(404, "Company not found or not active");

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "company.pause",
        resource: "company",
        resourceId: req.params.id,
      },
    });

    res.json({ success: true, status: "PAUSED" });
  } catch (err) { next(err); }
});

// POST /api/v1/companies/:id/resume
companyRouter.post("/:id/resume", async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): starts the schedules again
    await assertNotOwnReviewerInCompany(req.auth!.userId, req.auth!.tenantId, req.params.id); // EKP-08
    const result = await prisma.company.updateMany({
      where: { id: req.params.id, tenantId: req.auth!.tenantId, status: "PAUSED" },
      data: { status: "ACTIVE" },
    });
    if (result.count === 0) throw new AppError(404, "Company not found or not paused");

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "company.resume",
        resource: "company",
        resourceId: req.params.id,
      },
    });

    res.json({ success: true, status: "ACTIVE" });
  } catch (err) { next(err); }
});

// ─── COMPANY BUILDER (Freeform text → AI company) ──────

// POST /api/v1/companies/build — start building from freeform text
companyRouter.post("/build", paidOnce("company.build"), buildStartLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const body = z
      .object({
        description: z.string().min(10),
        agentCount: z.number().int().min(1).max(20).optional(),
        workflowDescription: z.string().optional(),
        customPipelineSteps: z.array(z.string()).optional(),
      })
      .parse(req.body);

    // Enrich description with extra parameters if provided
    let description = body.description;
    if (body.agentCount) {
      description += `\n\nRequested agent count: ${body.agentCount} agents.`;
    }
    if (body.workflowDescription) {
      description += `\n\nWorkflow description: ${body.workflowDescription}`;
    }
    if (body.customPipelineSteps?.length) {
      description += `\n\nCustom pipeline steps: ${body.customPipelineSteps.join(", ")}`;
    }

    await precheckAgentCapacity(req.auth!.tenantId); // before the model is paid: confirm would refuse the company anyway
    const session = await startBuildSession(req.auth!.tenantId, description);

    if (session.status === "error") {
      throw new AppError(403, "Company limit reached for your plan");
    }

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "company.build_start",
        resource: "company",
        details: { sessionId: session.sessionId, description: description.slice(0, 200) },
      },
    });

    res.status(201).json({
      sessionId: session.sessionId,
      status: session.status,
      turn: session.turn,
      companySpec: session.companySpec,
      // Return last assistant message for the client to display
      message: session.messages[session.messages.length - 1]?.content,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/companies/build/:sessionId/answer — answer clarification questions
companyRouter.post("/build/:sessionId/answer", paidOnce("company.build.answer"), buildAnswerLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS)
    const { answer } = z
      .object({ answer: z.string().min(1) })
      .parse(req.body);

    await precheckAgentCapacity(req.auth!.tenantId);
    const session = await continueBuildSession(req.params.sessionId as string, req.auth!.tenantId, answer);

    res.json({
      sessionId: session.sessionId,
      status: session.status,
      turn: session.turn,
      companySpec: session.companySpec,
      message: session.messages[session.messages.length - 1]?.content,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/companies/build/:sessionId/confirm — confirm and create the company
companyRouter.post("/build/:sessionId/confirm", async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): may create a schedule
    const session = await confirmBuild(req.params.sessionId, req.auth!.tenantId, req.auth!.userId, { role: req.auth!.role });

    res.status(201).json({
      sessionId: session.sessionId,
      status: session.status,
      companyId: session.companyId,
      companySpec: session.companySpec,
      droppedTools: (session as any).droppedTools ?? [],
    });
  } catch (err) { next(err); }
});

// GET /api/v1/companies/build/:sessionId — get session status
companyRouter.get("/build/:sessionId", async (req, res, next) => {
  try {
    const session = getSession(req.params.sessionId, req.auth!.tenantId);
    if (!session) throw new AppError(404, "Build session not found");
    if (session.companyId) await requireCompanyMember(session.companyId, req.auth!);

    res.json({
      sessionId: session.sessionId,
      status: session.status,
      turn: session.turn,
      companySpec: session.companySpec,
      companyId: session.companyId,
    });
  } catch (err) { next(err); }
});

// DELETE /api/v1/companies/:id — archive (soft-delete) a company
companyRouter.delete("/:id", requirePermission("company:delete"), async (req, res, next) => {
  try {
    const result = await prisma.company.updateMany({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
      data: { status: "ARCHIVED" },
    });
    if (result.count === 0) throw new AppError(404, "Company not found");
    // BRA-532: an archived company ends every document selection pinned to it.
    revokeKnowledgeCompany(req.auth!.tenantId, req.params.id);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "company.archive",
        resource: "company",
        resourceId: req.params.id,
      },
    });

    logger.info({ companyId: req.params.id }, "Company archived");
    res.json({ success: true, status: "ARCHIVED" });
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/agents — list agents for a company
companyRouter.get("/:id/agents", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const agents = await prisma.agent.findMany({
      where: { companyId: company.id },
      orderBy: { createdAt: "desc" },
      take: LIST_TAKE,
    });
    res.json(capRows(res, agents));
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/models — salt-okur model + yetki dökümü (BRA-UX-API-02)
companyRouter.get("/:id/models", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
      select: { id: true },
    });
    if (!company) throw new AppError(404, "Company not found");
    const authority = modelAuthorityEnabled()
      ? await loadModelAuthority({ tenantId: req.auth!.tenantId, companyId: company.id, role: req.auth!.role }) : undefined;
    res.json(await buildModelsOverview(req.auth!.tenantId, company.id, new Date(), authority));
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/models/options (MAL-08): the models that may be put on an agent now, and why not.
// Read only, for every member; the write is judged again by the agent routes. 404 while AGENT_MODEL_AUTHORITY is off.
companyRouter.get("/:id/models/options", async (req, res, next) => {
  try {
    if (!modelAuthorityEnabled()) throw new AppError(404, "Not found");
    res.json(await buildModelOptions({ tenantId: req.auth!.tenantId, companyId: req.params.id, role: req.auth!.role }));
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/second-readers (KOD-10): the models that may read the results of an agent or a step. Every save judges
// the choice again. 404 while SECOND_MODEL_READ is off.
companyRouter.get("/:id/second-readers", async (req, res, next) => {
  try {
    if (!secondReadEnabled()) throw new AppError(404, "Not found");
    const company = await prisma.company.findFirst({ where: { id: req.params.id, tenantId: req.auth!.tenantId }, select: { id: true } });
    if (!company) throw new AppError(404, "Company not found");
    res.json({ models: await readerModels(req.auth!.tenantId, company.id) });
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/summary — salt-okur şirket özeti (BRA-P0-11b)
companyRouter.get("/:id/summary", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
      select: { id: true, config: true },
    });
    if (!company) throw new AppError(404, "Company not found");
    res.json(await buildCompanySummary(req.auth!.tenantId, company.id, new Date(), company.config));
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/budget/projects — proje (=pipeline) bazlı bu ay harcaması (BRA-P1-06-N3).
// Yetki: router-wide authMiddleware (/summary ile aynı okuma erişimi); salt-okur, yeni rbac eylemi yok.
// KOD-04: with `?ledger=1` a member of the company also gets `ledger` (budget-ledger.ts), null when it could
// not be read. Without it the answer is unchanged.
companyRouter.get("/:id/budget/projects", async (req, res, next) => {
  try {
    const withLedger = req.query?.ledger === "1";
    if (withLedger) await requireMemberCompany(req.params.id, req.auth!);
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
      select: { id: true, config: true },
    });
    if (!company) throw new AppError(404, "Company not found");
    const view = await buildProjectBudget(req.auth!.tenantId, company.id, company.config);
    if (!withLedger) { res.json(view); return; }
    const ledger = await budgetLedger({ tenantId: req.auth!.tenantId, companyId: company.id }).catch((err: unknown) => {
      logger.warn({ err, companyId: company.id }, "Budget ledger could not be read");
      return null;
    });
    res.json({ ...view, ledger });
  } catch (err) { next(err); }
});

// PATCH /api/v1/companies/:id/budget — aylık bütçe (Company.config.monthlyBudgetUsd; BRA-P0-11c).
// Yetki: requirePermission("billing:budget") (ADMIN+; billing/router.ts tenant bütçe ucuyla aynı izin).
// config'in diğer anahtarları korunur; eşzamanlı yazma okunan config + updatedAt karşılaştırmasıyla yakalanır (config-swap.ts).
// MAL-04 p: optional compare-and-set. With `expectedMonthlyBudgetUsd` (number or null = no limit) the write
// happens only while the stored limit still equals it, checked under the same updatedAt lock; otherwise
// 409 BUDGET_CHANGED with the current limit and nothing is written. Without the field: unchanged behaviour.
const budgetSchema = z.object({
  monthlyBudgetUsd: z.unknown().refine((v) => v !== undefined, "monthlyBudgetUsd is required"),
  expectedMonthlyBudgetUsd: z.unknown().optional(),
});
const BUDGET_CHANGED = "BUDGET_CHANGED";
const budgetCents = (v: number): number => Math.round(v * 100);
companyRouter.patch("/:id/budget", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const body = budgetSchema.parse(req.body ?? {});
    let value: number | null = null;
    if (body.monthlyBudgetUsd !== null) {
      const v = validateBudgetInput(body.monthlyBudgetUsd);
      if (!v.ok) throw new AppError(400, v.error);
      value = v.value;
    }
    const compare = Object.prototype.hasOwnProperty.call(req.body ?? {}, "expectedMonthlyBudgetUsd");
    let expected: number | null = null;
    if (compare && body.expectedMonthlyBudgetUsd !== null) {
      const v = validateBudgetInput(body.expectedMonthlyBudgetUsd);
      if (!v.ok) throw new AppError(400, v.error.replace("monthlyBudgetUsd", "expectedMonthlyBudgetUsd"));
      expected = v.value;
    }
    const tenantId = req.auth!.tenantId;
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await prisma.company.findFirst({
        where: { id: req.params.id, tenantId },
        select: { config: true, updatedAt: true },
      });
      if (!existing) throw new AppError(404, "Company not found");
      const base = existing.config && typeof existing.config === "object" && !Array.isArray(existing.config)
        ? { ...(existing.config as Record<string, unknown>) } : {};
      if (compare) {
        // A stored null (accepted by POST /companies) means no limit, like a missing key.
        // Any other stored value that does not parse is never equal to anything: fail closed, write nothing.
        const present = Object.prototype.hasOwnProperty.call(base, BUDGET_CONFIG_KEY) && base[BUDGET_CONFIG_KEY] !== null;
        const current = parseMonthlyBudget(base);
        const same = !present ? expected === null
          : current !== null && expected !== null && budgetCents(current) === budgetCents(expected);
        if (!same) {
          throw new AppError(409, "Budget changed since it was read; review the current limit", { monthlyBudgetUsd: current, limitReadable: !present || current !== null }, BUDGET_CHANGED);
        }
      }
      if (value === null) delete base[BUDGET_CONFIG_KEY]; else base[BUDGET_CONFIG_KEY] = value;
      const result = await prisma.company.updateMany(configSwap({ id: req.params.id, tenantId, ...existing }, base as Record<string, unknown>));
      if (result.count === 0) continue;
      await prisma.activityLog.create({
        data: {
          tenantId,
          actor: req.auth!.userId,
          action: "company.budget.update",
          resource: "company",
          resourceId: req.params.id,
          details: { monthlyBudgetUsd: value },
        },
      });
      res.json({ success: true, monthlyBudgetUsd: value });
      return;
    }
    throw new AppError(409, "Company was modified concurrently; retry");
  } catch (err) { next(err); }
});

// PATCH /api/v1/companies/:id/model-mode — şirket model kipi + autoSelection (BRA-P0-06a-2).
// Body: { modelMode?: "DIRECT"|"CASCADE"|"COMPARE"|null, autoSelection?: { enabled: boolean }|null }; null = ayarı sil.
// Yetki: şirket PATCH'iyle aynı kapı (kimliği doğrulanmış kiracı üyesi; kurucu kararı 2026-11-15 "mevcut kapı kalır").
// Genel PATCH /:id bu anahtarları KABUL ETMEZ (allowlist dışı); oluşturmada (POST /) aynı doğrulama uygulanır.
// Yetki bilinçli olarak şirket PATCH'iyle aynı (en düşük üye rolü dahil); budget ucu gibi ADMIN şartı YOK.
// config'in diğer anahtarları korunur; eşzamanlı yazma okunan config + updatedAt karşılaştırmasıyla yakalanır (config-swap.ts).
companyRouter.patch("/:id/model-mode", async (req, res, next) => {
  try {
    const v = validateCompanyModeSettingsInput(req.body ?? {});
    if (!v.ok) throw new AppError(400, v.error);
    const tenantId = req.auth!.tenantId;
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await prisma.company.findFirst({
        where: { id: req.params.id, tenantId },
        select: { config: true, updatedAt: true },
      });
      if (!existing) throw new AppError(404, "Company not found");
      const merged = applyCompanyModeSettings(existing.config, v.value);
      // MAL-08: the mode itself stays with every member; a stored list it takes into use is judged.
      await assertCompanyModeChange({ tenantId, companyId: req.params.id, role: req.auth!.role, before: existing.config, after: merged });
      const result = await prisma.company.updateMany(configSwap({ id: req.params.id, tenantId, ...existing }, merged as Record<string, unknown>));
      if (result.count === 0) continue;
      await prisma.activityLog.create({
        data: {
          tenantId,
          actor: req.auth!.userId,
          action: "company.model_mode.update",
          resource: "company",
          resourceId: req.params.id,
          details: v.value as any,
        },
      });
      res.json({
        success: true,
        modelMode: (merged.modelMode as ModelMode | undefined) ?? null,
        autoSelection: (merged.autoSelection as { enabled: boolean } | undefined) ?? null,
      });
      return;
    }
    throw new AppError(409, "Company was modified concurrently; retry");
  } catch (err) { next(err); }
});

// POST /api/v1/companies/:id/agents — create agent for a company
const agentCreateSchema = z.object({
  name: z.string().min(1),
  role: z.string().min(1),
  systemPrompt: z.string().optional(),
  tools: z.array(z.string()).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  // BRA-P0-06a-2: ajan model kipi; null/yok = şirket ayarını miras al.
  modelMode: z.enum(MODEL_MODES).nullable().optional(),
  modelModeConfig: z.unknown().optional(),
});

/** Kip alanlarını Prisma verisine çevirir; geçersiz modelModeConfig -> 400. null = temizle. */
function agentModeFields(input: { modelMode?: ModelMode | null; modelModeConfig?: unknown }) {
  const out: { modelMode?: ModelMode | null; modelModeConfig?: Prisma.InputJsonValue | typeof Prisma.DbNull } = {};
  if (input.modelMode !== undefined) out.modelMode = input.modelMode;
  if (input.modelModeConfig !== undefined) {
    if (input.modelModeConfig === null) {
      out.modelModeConfig = Prisma.DbNull;
    } else {
      const v = validateModelModeConfigInput(input.modelModeConfig, secondReadEnabled());
      if (!v.ok) throw new AppError(400, v.error);
      out.modelModeConfig = v.value as Prisma.InputJsonValue;
    }
  }
  return out;
}

const agentUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  systemPrompt: z.string().optional(),
  tools: z.array(z.string()).optional(),
  // Agent settings use the supported flat fields below; Agent has no config column.
  config: z.never({ error: "Agent config is not supported; use the supported agent fields" }).optional(),
  // Per-agent model override — when set, this agent uses this specific
  // model id instead of the tenant-wide default from Settings → AI
  // Provider. Lets a user run e.g. Memory Curator on cheap Gemma 3 4B
  // and Sales Outreach on premium Claude Sonnet inside the same company.
  model: z.string().min(1).max(100).optional(),
  maxTokens: z.number().int().min(100).max(200_000).optional(),
  // Graduated autonomy (Feature D6) — how eager this agent is to pause for
  // approval on non-money tools. Money always needs approval regardless.
  autonomy: z.enum(["SUPERVISED", "BALANCED", "AUTONOMOUS"]).optional(),
  // BRA-P0-06a-2: model kipi (DIRECT/CASCADE/COMPARE) ve kip ayarı; null = temizle (şirketi miras al).
  modelMode: z.enum(MODEL_MODES).nullable().optional(),
  modelModeConfig: z.unknown().optional(),
});
// MAL-08: exists only while AGENT_MODEL_AUTHORITY is on, so with it off the body parses exactly as before. null = the model's default.
const agentEffortField = {
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
  /** What the person saw: another stored model or level answers 409 AGENT_CHANGED. */
  expected: z.object({ model: z.string().optional(), reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional() }).strict().optional(),
};

companyRouter.post("/:id/agents", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const data = agentCreateSchema.parse(req.body);
    // BRA-217: the tool list goes through the one validator BEFORE any write (role + plan + registry).
    const tools = await guardAgentTools({
      tenantId: req.auth!.tenantId, role: req.auth!.role, requested: data.tools ?? [], previous: [], where: "company.agent.create",
    });
    const modeFields = agentModeFields(data);
    // KOD-10: the second model that reads its results is never the one that writes them.
    if (secondReadEnabled()) {
      modeFields.modelModeConfig = keepReader(modeFields.modelModeConfig, null);
      assertAgentReader({ model: NEW_AGENT_MODEL, modelModeConfig: modeFields.modelModeConfig }, null,
        await loadReaderScope({ tenantId: req.auth!.tenantId, companyId: company.id, role: req.auth!.role }));
    }
    // MAL-08: a new agent may name models only through its model mode; those are choices like any other.
    await assertModelChange({
      tenantId: req.auth!.tenantId, companyId: company.id, role: req.auth!.role,
      before: { model: NEW_AGENT_MODEL }, after: { modelMode: modeFields.modelMode, modelModeConfig: modeFields.modelModeConfig },
    });
    const agent = await createAgentGuarded(req.auth!.tenantId, (db) => db.agent.create({
      data: {
        companyId: company.id,
        name: data.name,
        role: data.role,
        systemPrompt: data.systemPrompt ?? "",
        tools: tools as any,
        model: NEW_AGENT_MODEL,
        ...modeFields,
      },
    }));

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "agent.create",
        resource: "agent",
        resourceId: agent.id,
        details: { companyId: company.id, name: data.name, role: data.role, ...(modelAuthorityEnabled() ? { modelMode: agent.modelMode, modelModeConfig: agent.modelModeConfig } : {}) },
      },
    });

    res.status(201).json(agent);
  } catch (err) { next(err); }
});

// POST /api/v1/companies/:id/agents/compose — AI Agent Composer
//
// Takes a plain-English description, calls the tenant's configured LLM
// (BYOK Anthropic / OpenAI / Gemini / Groq / Ollama / etc.), and returns
// a draft. Only an explicitly confirmed payload may be saved.
//
// Tool whitelist is enforced — any tool name the LLM hallucinates is
// dropped during validation, returned in `droppedTools` so the user knows.
const agentComposeSchema = z.object({
  description: z.string().min(10).max(4000),
}).strict();

async function runComposer(tenantId: string, description: string, companyId: string) {
  try {
    return await composeAgent(tenantId, description, companyId);
  } catch (err) {
    // Surface common composer failures as 400 with actionable copy
    // instead of a generic 500. Two big buckets:
    //  - missing/invalid AI key → user must visit Settings
    //  - LLM returned non-JSON / bad shape → suggest a different provider
    const msg = err instanceof Error ? err.message : String(err);
    if (/no ai provider|api key|not initialized|configure/i.test(msg)) {
      throw new AppError(
        400,
        "Configure an AI provider in Settings → AI Provider before composing agents. Anthropic, OpenAI, Gemini, Groq, or self-hosted Ollama all work.",
      );
    }
    if (/json|valid agent spec|did not return/i.test(msg)) {
      throw new AppError(400, msg);
    }
    throw err;
  }
}

// Tek kayıt yolu: yalnızca onaylanan taslağı kaydet.
async function persistComposedAgent(
  req: { auth?: { tenantId: string; userId: string; role: string } },
  companyId: string,
  composed: { name: string; role: string; systemPrompt: string; tools: string[] },
  details: { source: string; droppedTools: string[] },
  once?: { key: string; approved: typeof composed },
) {
  if (once) {
    const saved = await createComposedAgentOnce({
      tenantId: req.auth!.tenantId, userId: req.auth!.userId, role: req.auth!.role, companyId, ...once,
      agent: composed, details, // the tool policy (BRA-217) runs inside
    });
    // A repeat reports what the first arrival dropped, not what this one would have dropped.
    const { droppedTools, policyDroppedTools } = saved.details as { droppedTools?: string[]; policyDroppedTools?: string[] };
    return { agent: saved.agent, replayed: saved.replayed, droppedTools: [...(droppedTools ?? []), ...(policyDroppedTools ?? [])] };
  }
  // BRA-217: the tools here were chosen by a model (compose) or sent back by the client (confirm): names this actor
  // may not assign are dropped (and reported as droppedTools), never persisted.
  const { accepted, dropped: policyDropped } = await filterAgentTools({
    tenantId: req.auth!.tenantId, role: req.auth!.role, requested: composed.tools, previous: [], where: "company.agent.compose",
  });
  const agent = await createAgentGuarded(req.auth!.tenantId, (db) => db.agent.create({
    data: {
      companyId,
      name: composed.name,
      role: composed.role,
      systemPrompt: composed.systemPrompt,
      tools: accepted as any,
      model: NEW_AGENT_MODEL,
    },
  }));
  await prisma.activityLog.create({
    data: {
      tenantId: req.auth!.tenantId,
      actor: req.auth!.userId,
      action: "agent.compose",
      resource: "agent",
      resourceId: agent.id,
      details: { companyId, ...details, ...(policyDropped.length > 0 ? { policyDroppedTools: policyDropped } : {}) },
    },
  });
  return { agent, replayed: false, droppedTools: [...details.droppedTools, ...policyDropped] };
}

async function findOwnCompany(req: { auth?: { tenantId: string } }, companyId: string) {
  const company = await prisma.company.findFirst({
    where: { id: companyId, tenantId: req.auth!.tenantId },
  });
  if (!company) throw new AppError(404, "Company not found");
  return company;
}

// POST /api/v1/companies/:id/agents/compose/draft — Taslak (KAYIT YOK)
//
// Tasarım 04-design §5.5 "Taslak → Oluştur" 1. adım. Aynı LLM çağrısı ve aynı
// oran sınırı; ajan YAZILMAZ, activity_log YAZILMAZ. İstemci taslağı tutar,
// düzenler ve POST …/agents/compose/confirm ile oluşturur (draftId/migration yok).
companyRouter.post("/:id/agents/compose/draft", paidOnce("agent.compose.draft"), agentComposeLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const companyId = req.params.id as string;
    await findOwnCompany(req, companyId);
    const { description } = agentComposeSchema.parse(req.body);
    await precheckAgentCapacity(req.auth!.tenantId); // BRA-UX-API-03k: no LLM spend for a tenant already at its agent limit
    const result = await runComposer(req.auth!.tenantId, description, companyId);
    res.json({
      draft: result.agent,
      droppedTools: result.droppedTools,
      provider: result.provider,
      model: result.model,
      tokens: { input: result.inputTokens, output: result.outputTokens },
    });
  } catch (err) { next(err); }
});

// POST /api/v1/companies/:id/agents/compose/confirm — Taslağı onayla ve kaydet
//
// LLM çağrısı YOK. Gövdedeki taslak güvenilmez istemci verisidir: composer'ın
// zod şeması + araç beyaz listesi yeniden uygulanır.
// Approval travels with the exact editable payload. Reject ambiguous decisions
// at either level instead of silently stripping a second decision field.
const approval = z.object({ confirmed: z.literal(true) }).strict();
const agentComposeConfirmSchema = approval.extend({
  draft: z.lazy(() => ComposedAgentSchema.strict()),
  // One key per draft: a repeated request (a browser may send a POST again after a lost connection) gets the first agent
  // back with 200 and saves nothing. Optional: a client without a key is served as before.
  idempotencyKey: z.string().min(8).max(128).optional(),
});

// Ajan kotası: BRA-UX-API-03k, AGENT_QUOTA_ENABLED bayrağı arkasında (varsayılan KAPALI; sayılar kurucudan, agent-capacity.ts).
companyRouter.post("/:id/agents/compose/confirm", agentComposeConfirmLimiter, async (req, res, next) => {
  try {
    const companyId = req.params.id as string;
    const company = await findOwnCompany(req, companyId);
    const { draft, idempotencyKey } = agentComposeConfirmSchema.parse(req.body);
    const { agent: composed, droppedTools } = sanitizeComposedDraft(draft);
    const saved = await persistComposedAgent(req, company.id, composed, { source: "draft", droppedTools },
      idempotencyKey === undefined ? undefined : { key: idempotencyKey, approved: draft });
    res.status(saved.replayed ? 200 : 201).json({ agent: saved.agent, droppedTools: saved.droppedTools });
  } catch (err) { next(err); }
});

companyRouter.post("/:id/agents/compose", agentComposeLimiter, (_req, res) => {
  res.status(410).json({ error: "Use compose/draft, then submit the reviewed draft to compose/confirm with confirmed: true." });
});

// PATCH /api/v1/companies/:companyId/agents/:agentId — update agent
companyRouter.patch("/:companyId/agents/:agentId", async (req, res, next) => {
  try {
    const { modelMode, modelModeConfig, expected, ...updateData }: z.infer<typeof agentUpdateSchema>
      & { reasoningEffort?: ReasoningEffort | null; expected?: { model?: string; reasoningEffort?: ReasoningEffort | null } } =
      (modelAuthorityEnabled() ? agentUpdateSchema.extend(agentEffortField) : agentUpdateSchema).parse(req.body);
    const { agent: updated } = await updateAgentWithHistory({
      tenantId: req.auth!.tenantId,
      companyId: req.params.companyId,
      agentId: req.params.agentId,
      actor: req.auth!.userId,
      data: { ...updateData, tools: updateData.tools as any, ...agentModeFields({ modelMode, modelModeConfig }) },
      kind: "update",
      toolActor: { role: req.auth!.role },
      expected,
    });

    res.json(updated);
  } catch (err) { next(err); }
});

// DELETE /api/v1/companies/:companyId/agents/:agentId — delete agent
companyRouter.delete("/:companyId/agents/:agentId", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.companyId, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const deleted = await prisma.agent.deleteMany({
      where: { id: req.params.agentId, companyId: company.id },
    });
    if (deleted.count === 0) throw new AppError(404, "Agent not found");

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "agent.delete",
        resource: "agent",
        resourceId: req.params.agentId,
      },
    });

    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── Natural Language Agent Editing ─────────────────────────

const nlEditSchema = z.object({
  instruction: z.string().min(1).max(2000),
}).strict();

const nlEditApplySchema = approval.extend({
  updatedConfig: z.object({
    name: z.string().min(1),
    role: z.string().min(1),
    systemPrompt: z.string(),
    model: z.string(),
    temperature: z.number().min(0).max(2),
    maxTokens: z.number().int().min(100).max(200000),
    tools: z.array(z.string()),
  }).strict(),
});

// POST /api/v1/companies/:companyId/agents/:agentId/nl-edit — Preview NL edit
companyRouter.post("/:companyId/agents/:agentId/nl-edit", paidOnce("agent.nl-edit"), async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const company = await prisma.company.findFirst({
      where: { id: req.params.companyId, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const agent = await prisma.agent.findFirst({
      where: { id: req.params.agentId, companyId: company.id },
    });
    if (!agent) throw new AppError(404, "Agent not found");

    const { instruction } = nlEditSchema.parse(req.body);

    // Build current config from agent DB fields
    const agentTools = (Array.isArray(agent.tools) ? agent.tools : []) as string[];
    const currentConfig: AgentConfig = {
      name: agent.name,
      role: agent.role,
      systemPrompt: agent.systemPrompt,
      model: agent.model,
      temperature: 0.7, // default — not stored in DB
      maxTokens: agent.maxTokens,
      tools: agentTools,
    };

    // BRA-261: only registered tools are ever proposed; a tool this user may not assign is dropped and reported.
    const preview = await previewNaturalLanguageEdit({
      instruction,
      currentConfig,
      tenantId: req.auth!.tenantId,
      role: req.auth!.role,
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "agent.nl-edit.preview",
        resource: "agent",
        resourceId: agent.id,
        details: {
          instruction,
          changesCount: preview.changes.length,
          fields: preview.changes.map((c) => c.field),
          droppedToolsCount: preview.droppedTools.length,
        },
      },
    });

    res.json({
      agentId: agent.id,
      preview,
      droppedTools: preview.droppedTools,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/companies/:companyId/agents/:agentId/nl-edit/apply — Apply previewed edit
companyRouter.post("/:companyId/agents/:agentId/nl-edit/apply", async (req, res, next) => {
  try {
    const { updatedConfig } = nlEditApplySchema.parse(req.body);
    const { agent: updated, version: nextVersion } = await updateAgentWithHistory({
      tenantId: req.auth!.tenantId,
      companyId: req.params.companyId,
      agentId: req.params.agentId,
      actor: req.auth!.userId,
      // Temperature is not persisted in the Agent schema.
      data: {
        name: updatedConfig.name,
        role: updatedConfig.role,
        systemPrompt: updatedConfig.systemPrompt,
        model: updatedConfig.model,
        maxTokens: updatedConfig.maxTokens,
        tools: updatedConfig.tools as any,
      },
      kind: "nl-edit",
      updatedFields: Object.keys(updatedConfig),
      toolActor: { role: req.auth!.role },
    });

    logger.info({ agentId: updated.id, version: nextVersion }, "NL edit applied to agent");

    res.json({
      success: true,
      agent: updated,
      version: nextVersion,
    });
  } catch (err) { next(err); }
});

// NOT (BRA-P2-03c): bu uç ham ActivityLog satırı döndürür (logs/total/offset); mobil (companies/[id].tsx, lib/api.ts)
// buna bağlı, şekli DEĞİŞMEZ. Mobil `activity-feed` `items`'a taşınınca bu uç sanitize/kapatılacak (ayrı bilet).
// GET /api/v1/companies/:id/activity — company-specific activity timeline
companyRouter.get("/:id/activity", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const offset = Number(req.query.offset) || 0;

    // Filter strictly by resourceId. Earlier this OR'd against a JSONB
    // path-equality on `details.companyId` — that branch is fragile
    // (any future writer that puts an attacker-controlled companyId
    // into the JSON blob without a tenant check would leak rows) and
    // it's also a planner pessimist: pgsql ends up sequential-scanning
    // activity_log because no GIN index covers the path expression.
    // The resourceId column is indexed and tenant-scoped — that's all
    // we need for the per-company timeline. Anything still writing
    // activity to `details.companyId` instead of `resourceId` is a
    // bug at the writer, not a query we should paper over here.
    const whereClause = {
      tenantId: req.auth!.tenantId,
      resourceId: company.id,
    };
    const logs = await prisma.activityLog.findMany({
      where: whereClause,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    });

    const total = await prisma.activityLog.count({ where: whereClause });

    res.json({ logs, total, limit, offset });
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/activity-feed — BRA-P2-03c: sanitize, salt-okur, imleçli şirket olay günlüğü.
// Yetki: router düzeyinde authMiddleware (tenant üyesi okur; /summary, /members GET ile aynı); yeni PrivilegedAction yok.
// `offset` desteklenmez (imleç modeli) → 400. Mantık + maskeleme company/activity.ts'te.
companyRouter.get("/:id/activity-feed", async (req, res, next) => {
  try {
    res.json(await loadCompanyActivity(prisma, {
      tenantId: req.auth!.tenantId,
      companyId: req.params.id,
      limitRaw: req.query.limit,
      cursorRaw: req.query.cursor,
      offsetRaw: req.query.offset,
    }));
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/contacts — company contacts (nested route)
companyRouter.get("/:id/contacts", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const contacts = await prisma.contact.findMany({
      where: { companyId: company.id },
      include: { deals: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    res.json(contacts);
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/deals — company deals (nested route)
companyRouter.get("/:id/deals", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const deals = await prisma.deal.findMany({
      where: { companyId: company.id },
      include: { contact: true },
      orderBy: { createdAt: "desc" },
      take: LIST_TAKE,
    });
    res.json(capRows(res, deals));
  } catch (err) { next(err); }
});

// GET /api/v1/companies/:id/webhooks — recent webhook events from activity log
companyRouter.get("/:id/webhooks", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    const logs = await prisma.activityLog.findMany({
      where: {
        tenantId: req.auth!.tenantId,
        resourceId: company.id,
        action: { startsWith: "webhook." },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    res.json(logs);
  } catch (err) { next(err); }
});
