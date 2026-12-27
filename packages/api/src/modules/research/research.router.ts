import { paidOnce } from "../../middleware/paid-once";
import { memberCompany, memberCompanyIds } from "../../lib/company-scope";
/**
 * Web research router.
 *
 * Endpoints:
 *   POST /api/v1/research          start a session (async)
 *   POST /api/v1/research/compare  multi-model compare-and-synthesize (E2/T8)
 *   POST /api/v1/research/cascade  cheapest-capable-first cascade (Forge P1)
 *   GET  /api/v1/research          list sessions for the tenant
 *   GET  /api/v1/research/:id      session detail + sources
 *   POST /api/v1/research/:id/cancel
 *   POST /api/v1/research/conversations            open a chat conversation (EK1-04 b, flag OFF)
 *   POST /api/v1/research/conversations/:id/close  close it (idempotent)
 *   GET  /api/v1/research/conversations/:id/usage  matched total once closed
 */

import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { prisma } from "../../lib/db";
import { assertSeat } from "../team-seats/gate";
import { AppError } from "../../middleware/error";
import { errorReasonField } from "../spend-cap/refusal-reason";
import { readRefusalMarks } from "../spend-cap/refusal-mark";
import { isSpendBlocked, SPEND_BLOCKED_PREFIX } from "../spend-cap/spend-stop";
import { startCompare, startResearch } from "./research.service";
import { RESEARCH_LIMITS } from "./research-limits";
import { runTenantCascade, runTenantSelectedCascade } from "./cascade.service";
import { listCompareSelectionOptions } from "../../services/compare-options";
import { bindConversation, closeConversation, conversationUsageEnabled, openConversation, readConversationUsage } from "./conversation-usage";

import { withTeamActor } from "../../services/team-model-policy";
import { askOptionsOfCompany, assertAskAllowed, modelAuthorityEnabled } from "../company/model-authority";

export const researchRouter = Router();
researchRouter.use(authMiddleware);

// Each session costs $0.10-$1.00 depending on rounds + provider; cap
// at 20 sessions/hour/tenant so a bug in a pipeline can't burn the
// search-API budget.
const startLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  maxRequests: 20,
  keyPrefix: "rl:research:start",
});

const startSchema = z.object({
  companyId: z.string().min(1),
  query: z.string().min(5).max(1000),
  maxRounds: z.number().int().min(RESEARCH_LIMITS.maxRounds.min).max(RESEARCH_LIMITS.maxRounds.max).optional(),
  maxSources: z.number().int().min(RESEARCH_LIMITS.maxSources.min).max(RESEARCH_LIMITS.maxSources.max).optional(),
  maxCostUsd: z.number().min(RESEARCH_LIMITS.maxCostUsd.min).max(RESEARCH_LIMITS.maxCostUsd.max).optional(),
  // E2/T8: augment the final synthesis with a multi-model compare across
  // the tenant's configured providers (embedded in findings.multiModel).
  multiModel: z.boolean().optional(),
});

researchRouter.post("/", paidOnce("research.start", { idsOnly: true }), startLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const body = startSchema.parse(req.body);
    const company = await prisma.company.findFirst({
      where: { id: body.companyId, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");
    await assertAskAllowed(req.auth!, body.companyId);
    const { sessionId } = await withTeamActor(req.auth!, body.companyId, () => startResearch({
      tenantId: req.auth!.tenantId,
      companyId: body.companyId,
      query: body.query,
      maxRounds: body.maxRounds,
      maxSources: body.maxSources,
      maxCostUsd: body.maxCostUsd,
      multiModel: body.multiModel,
      startedByUserId: req.auth!.userId,
    }));
    res.status(201).json({ id: sessionId, status: "PENDING" });
  } catch (err) { next(err); }
});

// ── Multi-model compare-and-synthesize (E2/T8 — plan §2.5) ──
//
// Runs ONE task on ≤3 of the tenant's OWN configured providers in
// parallel, then the tenant-default provider synthesizes (consensus +
// disagreements + final answer). Async like POST /: returns a session id,
// poll GET /research/:id — the result lands in findings.multiModel.
// Costs up to 4 LLM calls per request → same 20/hour ceiling, own bucket.
const compareLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  maxRequests: 20,
  keyPrefix: "rl:research:compare",
});

const compareSchema = z.object({
  selections: z.array(z.object({
    provider: z.string().min(1), model: z.string().min(1),
    reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  }).strict()).min(1).max(3).optional(),
  companyId: z.string().min(1),
  query: z.string().min(5).max(1000),
  maxCandidates: z.number().int().min(1).max(3).optional(),
  maxTokensPerCandidate: z.number().int().min(256).max(8192).optional(),
  maxCostUsd: z.number().min(0.1).max(10).optional(),
  // Optional debate rounds (0 = classic compare). Budget-gated server-side.
  debateRounds: z.number().int().min(0).max(3).optional(),
}).strict();

const compareOptionsQuery = z.object({ companyId: z.string().min(1) }).strict();

researchRouter.get("/compare/options", async (req, res, next) => {
  try {
    const { companyId } = compareOptionsQuery.parse(req.query);
    const company = await prisma.company.findFirst({
      where: { id: companyId, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");
    const selections = await listCompareSelectionOptions(req.auth!.tenantId);
    res.set("Cache-Control", "private, no-store");
    res.json({ companyId, maxCandidates: 3, selections });
  } catch (err) { next(err); }
});

researchRouter.post(["/compare", "/compare/selected"], paidOnce("research.compare", { idsOnly: true }), compareLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const body = compareSchema.parse(req.body);
    if (req.path === "/compare/selected" && body.selections === undefined) throw new AppError(400, "Explicit model selections required");
    const company = await prisma.company.findFirst({
      where: { id: body.companyId, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");
    await assertAskAllowed(req.auth!, body.companyId);
    const { sessionId } = await withTeamActor(req.auth!, body.companyId, () => startCompare({
      tenantId: req.auth!.tenantId,
      companyId: body.companyId,
      query: body.query,
      selections: body.selections,
      maxCandidates: body.maxCandidates,
      maxTokensPerCandidate: body.maxTokensPerCandidate,
      maxCostUsd: body.maxCostUsd,
      debateRounds: body.debateRounds,
      startedByUserId: req.auth!.userId,
    }));
    res.status(201).json({ id: sessionId, status: "PENDING" });
  } catch (err) { next(err); }
});

// ── Cascade: cheapest-capable-first, escalate-on-low-confidence (Forge P1) ──
//
// Runs `prompt` on the tenant's cheapest configured provider first;
// escalates to a costlier tenant-configured provider only when the
// answer's (heuristic) confidence is below threshold. Synchronous —
// bounded by the tenant's own provider count (small, no polling needed
// unlike the async research/compare sessions above). Candidates are the
// tenant's OWN BYOK rows only (cascade.service.ts#runTenantCascade).
const cascadeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  maxRequests: 20,
  keyPrefix: "rl:research:cascade",
});

const cascadeSchema = z.object({
  companyId: z.string().min(1).optional(),
  prompt: z.string().min(1).max(4000),
  confidenceThreshold: z.number().min(0).max(1).optional(),
  secondOpinion: z.boolean().optional(),
  budgetUsdCap: z.number().min(0).max(10).optional(),
});

// EK1-04 b: a server-issued id from POST /conversations. The field exists only
// while the flags are ON, so with them OFF both cascade bodies parse exactly as before.
const conversationField = { conversationId: z.string().uuid().optional() };

/** Each provider attempt of this request is recorded under the conversation (flags ON, id given). */
async function conversationCalls(auth: { tenantId: string; userId: string }, conversationId?: string) {
  if (!conversationId || !conversationUsageEnabled()) return {};
  return { calls: await bindConversation(auth, conversationId) };
}

/**
 * MAL-01: under the cap each attempt is held against the budgets, so a named
 * company must be one this person may use. With the flag OFF the field keeps
 * its old meaning (team policy only) and an unknown company changes nothing.
 */
async function cascadeScope(auth: NonNullable<Request["auth"]>, companyId?: string) {
  if (process.env.PROVIDER_SPEND_CAP !== "true") return {};
  if (companyId && !await prisma.company.findFirst({ where: { id: companyId, ...memberCompany(auth) }, select: { id: true } })) {
    throw new AppError(404, "Company not found", undefined, "SPEND_COMPANY_UNKNOWN");
  }
  return { scope: { userId: auth.userId, ...(companyId ? { companyId } : {}) } };
}

/** Refusals of a chat call that are no server fault. A reached budget is not here: the error handler answers it (402). */
const SPEND_REFUSALS: Readonly<Record<string, readonly [status: number, message: string, code: string]>> = {
  "company-needed": [409, "Name the company this chat belongs to: a company budget is set.", "SPEND_COMPANY_NEEDED"],
  "company-inactive": [409, "This company is not active.", "SPEND_COMPANY_INACTIVE"],
  "unknown-cost": [409, "Paid calls wait until an administrator states the cost of an earlier call.", "SPEND_COST_WAITING"],
  "price-unknown": [409, "This model has no known price, so it cannot be used under a budget.", "SPEND_PRICE_UNKNOWN"],
  "budget-unreadable": [409, "The budget cannot be read.", "SPEND_BUDGET_UNREADABLE"],
  halted: [409, "Paid calls are stopped.", "SPEND_HALTED"],
  unavailable: [503, "The budget could not be checked. Nothing was sent.", "SPEND_UNAVAILABLE"],
};
const cascadeError = (err: unknown) => {
  const reason = isSpendBlocked(err) ? (err as Error).message.slice(SPEND_BLOCKED_PREFIX.length) : "";
  if (!Object.hasOwn(SPEND_REFUSALS, reason)) return err;
  const [status, message, code] = SPEND_REFUSALS[reason];
  return new AppError(status, message, undefined, code);
};

researchRouter.post("/cascade", paidOnce("research.cascade"), cascadeLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const body: z.infer<typeof cascadeSchema> & { conversationId?: string } =
      (conversationUsageEnabled() ? cascadeSchema.extend(conversationField) : cascadeSchema).parse(req.body);
    await assertAskAllowed(req.auth!, body.companyId);
    const scope = await cascadeScope(req.auth!, body.companyId);
    const calls = await conversationCalls(req.auth!, body.conversationId);
    const result = await withTeamActor(req.auth!, body.companyId, () => runTenantCascade(req.auth!.tenantId, body.prompt, {
      confidenceThreshold: body.confidenceThreshold,
      secondOpinion: body.secondOpinion,
      budgetUsdCap: body.budgetUsdCap,
      ...(body.companyId ? { companyId: body.companyId } : {}),
      ...calls,
      ...scope,
    }));
    res.status(200).json(result);
  } catch (err) { next(cascadeError(err)); }
});

// Additive paths: an older server returns 404 instead of stripping a selection
// from a legacy cascade request and silently running its automatic model.
researchRouter.get("/cascade/options", async (req, res, next) => {
  try {
    const selections = await listCompareSelectionOptions(req.auth!.tenantId);
    res.set("Cache-Control", "private, no-store");
    // MAL-08: asked for one company, every choice says whether that company may use it now. Older phones do not ask.
    const companyId = modelAuthorityEnabled() && req.query.companyId !== undefined ? z.string().min(1).parse(req.query.companyId) : undefined;
    if (companyId !== undefined) {
      res.json({ selectionContract: "exact-single-v1", companyId, selections: await askOptionsOfCompany(req.auth!, companyId, selections) });
      return;
    }
    res.json({ selectionContract: "exact-single-v1", selections });
  } catch (err) { next(err); }
});

const selectedCascadeSchema = cascadeSchema.extend({
  selection: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  }).strict(),
  secondOpinion: z.literal(false).optional(),
}).strict();

researchRouter.post("/cascade/selected", paidOnce("research.cascade"), cascadeLimiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const body: z.infer<typeof selectedCascadeSchema> & { conversationId?: string } =
      (conversationUsageEnabled() ? selectedCascadeSchema.extend(conversationField) : selectedCascadeSchema).parse(req.body);
    await assertAskAllowed(req.auth!, body.companyId, body.selection.provider);
    const scope = await cascadeScope(req.auth!, body.companyId);
    const calls = await conversationCalls(req.auth!, body.conversationId);
    const result = await withTeamActor(req.auth!, body.companyId, () => runTenantSelectedCascade(req.auth!.tenantId, body.prompt, body.selection, {
      confidenceThreshold: body.confidenceThreshold,
      secondOpinion: body.secondOpinion,
      budgetUsdCap: body.budgetUsdCap,
      ...(body.companyId ? { companyId: body.companyId } : {}),
      ...calls,
      ...scope,
    }));
    res.status(200).json(result);
  } catch (err) { next(cascadeError(err)); }
});

// ── Conversations (EK1-04 b): chat cost recorded per provider call ──
// Registered before "/:id" so "conversations" is never read as a session id.
// Unmounted behaviour (404) while WORK_SESSIONS or RUN_RECEIPT_USAGE is OFF.
const conversationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  maxRequests: 60,
  keyPrefix: "rl:research:conversation",
  identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined,
});
const conversationsOn: RequestHandler = (_req, _res, next) =>
  next(conversationUsageEnabled() ? undefined : new AppError(404, "Not found"));

researchRouter.post("/conversations", conversationsOn, conversationLimiter, async (req, res, next) => {
  try {
    z.object({}).strict().parse(req.body ?? {});
    const { id } = await openConversation(req.auth!);
    res.set("Cache-Control", "private, no-store");
    res.status(201).json({ id });
  } catch (err) { next(err); }
});

// Close and usage are cheap owner-scoped reads/writes; a generous bucket of their own.
const conversationReadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  maxRequests: 600,
  keyPrefix: "rl:research:conversation-read",
  identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined,
});

researchRouter.post("/conversations/:id/close", conversationsOn, conversationReadLimiter, async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await closeConversation(req.auth!, String(req.params.id)));
  } catch (err) { next(err); }
});

researchRouter.get("/conversations/:id/usage", conversationsOn, conversationReadLimiter, async (req, res, next) => {
  try {
    const usage = await readConversationUsage(req.auth!, String(req.params.id));
    if (!usage) throw new AppError(404, "Conversation not found");
    res.set("Cache-Control", "private, no-store");
    res.json(usage);
  } catch (err) { next(err); }
});

researchRouter.get("/", async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 30, 100);
    const sessions = await prisma.webResearchSession.findMany({
      where: { tenantId: req.auth!.tenantId, companyId: { in: await memberCompanyIds(req.auth!) } },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: {
        id: true,
        companyId: true,
        query: true,
        status: true,
        costUsd: true,
        startedAt: true,
        completedAt: true,
        createdAt: true,
      },
    });
    res.json(sessions);
  } catch (err) { next(err); }
});

researchRouter.get("/:id", async (req, res, next) => {
  try {
    const session = await prisma.webResearchSession.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId, companyId: { in: await memberCompanyIds(req.auth!) } },
      include: {
        sources: {
          orderBy: { fetchedAt: "asc" },
          select: {
            id: true,
            url: true,
            title: true,
            relevance: true,
            fetchedAt: true,
            // Truncate content for the list view; full text via a
            // dedicated /sources/:id endpoint if we add one later.
            content: false,
          },
        },
      },
    });
    if (!session) throw new AppError(404, "Research session not found");
    const marks = await readRefusalMarks({ tenantId: req.auth!.tenantId, resource: "research_session", resourceId: session.id }, [session.error]);
    res.json({ ...session, ...errorReasonField(session.error, marks, { paid: Number(session.costUsd ?? 0) > 0 }) });
  } catch (err) { next(err); }
});

researchRouter.post("/:id/cancel", async (req, res, next) => {
  try {
    const session = await prisma.webResearchSession.findFirst({
      where: { id: req.params.id, tenantId: req.auth!.tenantId, companyId: { in: await memberCompanyIds(req.auth!) } },
    });
    if (!session) throw new AppError(404, "Research session not found");
    if (session.status === "COMPLETED" || session.status === "FAILED") {
      res.json({ success: true, status: session.status });
      return;
    }
    // Soft-cancel: the loop polls status before each round. The next
    // round will see CANCELLED and bail out before the next search.
    const updated = await prisma.webResearchSession.update({
      where: { id: session.id },
      data: { status: "CANCELLED", completedAt: new Date() },
    });
    res.json({ success: true, status: updated.status });
  } catch (err) { next(err); }
});
