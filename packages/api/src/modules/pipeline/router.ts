import { paidOnce } from "../../middleware/paid-once";
import { memberCompany } from "../../lib/company-scope";
import { changeWorkSession, joinWorkSession, sessionRequest } from "../../lib/work-session";
import { carryPlanConsent, startConsent } from "../../services/run-consent";
import { lockSchedule, checkScheduleEdit, configureSchedule, policyEnabled, scheduleFields } from "./schedule-policy";
import { clockFields, zoneToStore } from "./schedule-clock";
import { bindSchedule, definitionOf, ownScheduleRuns, scheduleSessionsEnabled } from "./schedule-session";
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { memberKeysOn } from "../../services/member-key-route";
import { LIST_TAKE, capRows } from "../../lib/list-cap";
import { AppError } from "../../middleware/error";
import { ScopeStopError } from "./scope-stop-guard";
import { isRetiredRefusal } from "../../lib/retired-models";
import { toPublicCompany } from "../company/redact";
import { publicPipeline } from "./public-pipeline";
import { rateLimit } from "../../middleware/rateLimit";
import { z } from "zod";
import { enqueueRun, registerSchedule, removeSchedule } from "./runner";
import { scheduleQueue } from "../../lib/queue";
import * as cron from "node-cron";
import { claimQuota } from "../billing/metering";
import { parseJobBudget, type JobBudget } from "../run/job-budget";
import { toPublicRun } from "../run/public-run";
import { computerTargetEnabled, computerTaskField, holdTarget, launchTarget, sameWork } from "../run/computer-target";
import { onlyOnComputer } from "../run/computer-task";
import { assertPlaybookEdit, playbookReplayBudget } from "../templates/playbook";
import type { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { digestRouter } from "../digest/digest-router";
import { digestRunBudget } from "../digest/digest-run-budget";
import { notAnchorRun, publicRun } from "../run/anchor-run";
import { computerScopeRouter } from "../run/computer-scope";
import { assertDigestSchedule } from "../digest/digest-schedule";
import { logger } from "../../lib/logger";
import { getTenantAIConfig, chatCompletion, type AIProviderType, type ChatMessage } from "../../services/ai-client";
// D-013: the NL pipeline builder is a single-completion surface — it must
// honor the SAME D-009 policy the run loop and the other one-shot surfaces
// (composer/explain/builder) do (BYOK → counted trial → opt-in/PAID system →
// honest error) instead of unconditionally spending the shared system
// Anthropic key for EVERY tenant. getTenantAIConfig stays for the cost
// estimate below (a read-only provider/model lookup that never dials the LLM).
import { resolveTenantCompletionLink, commitTrialCompletion, refundTrialCompletion } from "../../services/provider-chain";
import { estimatePipelineCostUsd } from "../../lib/modelPricing";
import { assertNoReservedStepNames } from "./reserved-step-names";
import { isMilestoneEvidenceGateEnabled } from "./milestone-evidence";
import { assertGatesCanBeKept } from "./stage-approval";
import { codeJobsRouter } from "./code-jobs.router";
import { assertNotOwnReviewer, assertReviewersCanSign, assertStepsUnchanged, reviewerChoice, sameSteps, startsAlone, stepsChangedError, stepsRevision } from "./reviewer-choice";
import { isOrderedReviewGateEnabled } from "./ordered-review";
import { orderedReviewRouter } from "./ordered-review-router";
import { foreignStart } from "./foreign-data";
import { planLimitHint } from "../../lib/subscription-copy";
import { requirePermission } from "../../middleware/require-permission";
import { PROJECT_BUDGET_ACTION, PROJECT_BUDGET_KEY, assertExpectedBudget, expectedBudget, parseBudget } from "../spend-cap/scope-limits";
import { runCostConsentEnabled } from "../spend-cap/run-cost-quote";
import { readRunCostQuote, requireRunCostConsent, storeRunCostConsent } from "../spend-cap/run-cost-consent";
import { assertSeat, assertSeatToAutomate } from "../team-seats/gate";

// Expensive endpoints — per-tenant throttle to prevent Claude API cost abuse.
const naturalLanguageBuilderLimiter = rateLimit({ windowMs: 60_000, maxRequests: 10, keyPrefix: "rl:pipeline:nl" });
const runTriggerLimiter = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:pipeline:run" });

export const pipelineRouter = Router();
pipelineRouter.use("/ordered-reviews", orderedReviewRouter); // EKP-08 c: own auth, 404 while ORDERED_REVIEW_GATE is OFF
pipelineRouter.use("/code-jobs", codeJobsRouter); // KOD-02: own auth, 404 while COMPUTER_TARGET is OFF
pipelineRouter.use(authMiddleware);

const createSchema = z.object({
  companyId: z.string(),
  name: z.string().min(1),
  description: z.string().optional(),
  trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]).default("MANUAL"),
  schedule: z.string().optional(),
  timeZone: z.string().nullable().optional(), // OTO-04: schedule-clock.ts
  // Topology — SEQUENTIAL keeps the existing array-order behaviour
  // (default for every legacy pipeline); HIERARCHICAL turns the
  // pipeline into a manager+workers crew. Steps are not used by
  // HIERARCHICAL but the column is required by the schema; the
  // service accepts an empty array for that case.
  pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]).default("SEQUENTIAL"),
  managerAgentId: z.string().optional(),
  maxDelegationDepth: z.number().int().min(1).max(10).default(3),
  steps: z.array(z.object({
    name: z.string(),
    agentRole: z.string(),
    order: z.number(),
    config: z.record(z.string(), z.unknown()).optional(),
  })),
}).superRefine((val, ctx) => {
  if (val.pipelineType === "HIERARCHICAL" && !val.managerAgentId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["managerAgentId"],
      message: "Hierarchical pipelines require a managerAgentId",
    });
  }
  // SCHED-06 — a SCHEDULED pipeline without a valid cron schedule would be
  // silently dropped by the scheduler filter, so reject it at the door.
  if (val.trigger === "SCHEDULED") {
    if (!val.schedule || !cron.validate(val.schedule)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["schedule"],
        message: "SCHEDULED pipelines require a valid cron schedule",
      });
    }
  }
});

// POST /api/v1/pipelines/from-natural-language — doğal dil açıklamasından pipeline oluştur
const nlPipelineSchema = z.object({
  companyId: z.string(),
  // Cap at 2000 chars (ISS-004): the description is fed to Claude and a
  // 9.5KB jailbreak payload can rack up serious cost in milliseconds. The
  // builder needs maybe 100-500 chars to produce a sensible pipeline.
  description: z
    .string()
    .min(10, "Description must be at least 10 characters")
    .max(2000, "Description is too long — keep it under 2000 characters"),
  name: z.string().min(1).max(120).optional(),
});

pipelineRouter.post("/from-natural-language", paidOnce("pipeline.from-natural-language"), naturalLanguageBuilderLimiter, async (req, res, next) => {
  try {
    const { companyId, description, name } = nlPipelineSchema.parse(req.body);

    // Verify company ownership
    const company = await prisma.company.findFirst({
      where: { id: companyId, ...memberCompany(req.auth!) },
      include: { agents: { select: { name: true, role: true } } },
    });
    if (!company) throw new AppError(404, "Company not found");
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model

    // Build agent context for the prompt
    const agentList = company.agents.length > 0
      ? company.agents.map((a) => `- ${a.name} (role: ${a.role})`).join("\n")
      : "- No agents defined yet (use generic role names like 'researcher', 'writer', 'analyst')";

    const systemPrompt = `You are a pipeline architect for an AI company automation platform. Given a natural language description of a workflow, generate a structured pipeline configuration in JSON.

The company has these agents available:
${agentList}

Output ONLY valid JSON matching this schema (no explanation, no markdown):
{
  "name": "string — pipeline name",
  "trigger": "MANUAL" | "SCHEDULED",
  "schedule": "string (cron syntax, only if trigger is SCHEDULED, otherwise null)",
  "steps": [
    {
      "name": "string — step name",
      "agentRole": "string — must match one of the agent names or roles listed above",
      "order": number,
      "config": {}
    }
  ]
}

Rules:
- Steps must be in logical execution order
- agentRole must match an existing agent name or role from the list above
- For scheduled pipelines, use valid cron syntax
- Keep step names concise and action-oriented
- Maximum 8 steps per pipeline
- If a step needs to run after another, use sequential order numbers
- For parallel steps, assign the same order number`;

    // Resolve the tenant's D-009 chain head (BYOK → counted trial → opt-in/
    // PAID system → honest error). If NOTHING may serve (BYOK-less FREE with a
    // spent trial, an unusable-key tenant that never opted into system
    // fallback, etc.) return a friendly 400 — the shared system Anthropic key
    // is NEVER silently spent for a keyless tenant here (the D-013 bleed this
    // endpoint used to be: it dialed env.ANTHROPIC_API_KEY unconditionally for
    // every tenant, even ones with their own BYOK key configured).
    let link;
    try {
      link = await resolveTenantCompletionLink(req.auth!.tenantId);
    } catch {
      throw new AppError(
        400,
        "No AI provider configured. Add one in Settings → AI Provider to build pipelines from natural language.",
      );
    }

    const builderMessages: ChatMessage[] = [
      { role: "user", content: `Create a pipeline for: ${description}` },
    ];
    let completion;
    try {
      completion = await chatCompletion(link.config, systemPrompt, builderMessages, 1024, { stopScope: { companyId } });
    } catch (err) {
      logger.error(
        {
          tenantId: req.auth!.tenantId,
          companyId,
          provider: link.config.provider,
          model: link.config.model,
          err,
        },
        "Pipeline NL builder provider call failed",
      );
      // Refund an unused hosted-trial cost reservation before rethrowing —
      // symmetric with the commit below (exactly one of the two must fire).
      await refundTrialCompletion(req.auth!.tenantId, link.source);
      if (err instanceof ScopeStopError || isRetiredRefusal(err)) throw err;
      throw new AppError(502, "Couldn't reach your AI provider to generate the pipeline. Try again shortly.");
    }
    // Count the trial slot only after a successful serve (D-009/D-013 parity).
    await commitTrialCompletion(req.auth!.tenantId, link.source, completion);

    // Cost telemetry — without this, every NL pipeline build is an
    // un-tracked LLM charge that won't show up in usage analytics.
    logger.info(
      {
        tenantId: req.auth!.tenantId,
        companyId,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        provider: completion.provider,
        model: completion.model,
        source: link.source,
      },
      "Pipeline NL builder LLM call completed",
    );

    const rawText = completion.content;

    // Parse the JSON response
    let pipelineConfig: {
      name: string;
      trigger: "MANUAL" | "SCHEDULED";
      schedule?: string;
      steps: Array<{ name: string; agentRole: string; order: number; config?: Record<string, unknown> }>;
    };

    try {
      // Strip markdown code blocks if present
      const cleaned = rawText.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
      pipelineConfig = JSON.parse(cleaned);
    } catch {
      throw new AppError(422, "Failed to parse AI-generated pipeline config. Please try a more detailed description.");
    }

    // Validate parsed config
    if (!pipelineConfig.steps || pipelineConfig.steps.length === 0) {
      throw new AppError(422, "No steps were generated. Please provide a more detailed description.");
    }

    // BRA-111b: step names the hierarchical runner uses for its own rows are not allowed in user/AI-written steps.
    assertNoReservedStepNames(pipelineConfig.steps);

    // EKP-08: a model names no reviewer that a person could not choose.
    await assertReviewersCanSign({ tenantId: req.auth!.tenantId, companyId: companyId, steps: pipelineConfig.steps, pipelineType: "SEQUENTIAL", requester: null });
    assertNotOwnReviewer(req.auth!.userId, { trigger: pipelineConfig.trigger ?? "MANUAL", enabled: true, steps: pipelineConfig.steps });

    // Use provided name if given
    if (name) pipelineConfig.name = name;

    // Create the pipeline
    const pipeline = await prisma.pipeline.create({
      data: {
        companyId,
        name: pipelineConfig.name,
        trigger: pipelineConfig.trigger ?? "MANUAL",
        schedule: pipelineConfig.schedule ?? null,
        steps: pipelineConfig.steps as any,
      },
    });

    // E4 — register the schedule for an NL-generated SCHEDULED pipeline (G1).
    // The NL builder can emit a cron schedule; validate before registering so
    // a malformed AI-produced pattern is logged-and-skipped, not thrown.
    if (pipeline.trigger === "SCHEDULED" && pipeline.enabled && pipeline.schedule) {
      await registerSchedule(pipeline);
    }
    if (pipeline.trigger === "SCHEDULED") await bindSchedule(req.auth!, pipeline);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "pipeline.created_from_nl",
        resource: "pipeline",
        resourceId: pipeline.id,
        details: { description, generatedName: pipelineConfig.name, stepCount: pipelineConfig.steps.length },
      },
    });

    res.status(201).json({
      pipeline: { ...publicPipeline(pipeline), ...clockFields(pipeline) },
      generatedFrom: description,
      aiModel: completion.model,
    });
  } catch (err) { next(err); }
});

const updatePipelineSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]).optional(),
  schedule: z.string().optional(),
  timeZone: z.string().nullable().optional(), // OTO-04: schedule-clock.ts
  enabled: z.boolean().optional(),
  steps: z.array(z.object({
    name: z.string(),
    agentRole: z.string(),
    order: z.number(),
    config: z.record(z.string(), z.unknown()).optional(),
  })).optional(),
  /** EKP-08: `stepsRevision` of the GET these steps were edited from; 409 when somebody saved others since. */
  stepsRevision: z.unknown().optional(),
}).superRefine((val, ctx) => {
  // When a PATCH explicitly sets trigger=SCHEDULED it must carry a valid cron
  // schedule in the same request (SCHED-06). When it only supplies a schedule
  // string (keeping an existing SCHEDULED trigger), that string must still be
  // a valid pattern. Fuller "resulting-state" validation lives in the handler.
  if (val.trigger === "SCHEDULED" && (!val.schedule || !cron.validate(val.schedule))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["schedule"],
      message: "SCHEDULED pipelines require a valid cron schedule",
    });
  } else if (val.schedule !== undefined && !cron.validate(val.schedule)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["schedule"],
      message: "Invalid cron schedule",
    });
  }
});

// GET /api/v1/pipelines?companyId=xxx
pipelineRouter.get("/", async (req, res, next) => {
  try {
    const { companyId } = req.query;
    if (companyId !== undefined && (typeof companyId !== "string" || !companyId)) throw new AppError(400, "Invalid company");
    // Verify company belongs to tenant
    const company = await prisma.company.findFirst({
      where: { id: companyId as string, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");

    if (policyEnabled()) {
      const tenantId = req.auth!.tenantId;
      const rows = await tenantTx(tx => tx.pipeline.findMany({
        where: { companyId: company.id, company: memberCompany(req.auth!) },
        include: { schedulePolicy: true }, orderBy: { createdAt: "desc" }, take: LIST_TAKE,
      }), { isolationLevel: "RepeatableRead" });
      res.set("Cache-Control", "private, no-store");
      res.json(capRows(res, rows).map(({ schedulePolicy, ...row }) => ({
        ...publicPipeline(row), ...clockFields(row), ...scheduleFields({ ...row, schedulePolicy }, tenantId),
      })));
      return;
    }
    const pipelines = await prisma.pipeline.findMany({
      where: { companyId: company.id },
      orderBy: { createdAt: "desc" },
      take: LIST_TAKE,
    });
    res.json(capRows(res, pipelines).map(row => ({ ...publicPipeline(row), ...clockFields(row) })));
  } catch (err) { next(err); }
});

// GET /api/v1/pipelines/scheduled — the scheduling dashboard feed (E4/T5).
//
// nextRunAt is read live from the BullMQ JobScheduler (source of truth for the
// next fire), lastRunAt from the DB column stamped by processScheduledTick.
// Every field is real — no placeholder/hardcoded values; an empty result is a
// genuine empty [] (no schedulers registered for this tenant).
//
// MUST be declared before GET /:id so "/scheduled" isn't captured as an :id.
pipelineRouter.get("/scheduled", async (req, res, next) => {
  try {
    // Tenant-scope: only this tenant's SCHEDULED pipelines. Optional companyId
    // query narrows further (and is ownership-checked when present).
    const companyId = req.query.companyId as string | undefined;
    if (companyId !== undefined && (typeof companyId !== "string" || !companyId)) throw new AppError(400, "Invalid company");
    if (companyId) {
      const company = await prisma.company.findFirst({
        where: { id: companyId, ...memberCompany(req.auth!) },
        select: { id: true },
      });
      if (!company) throw new AppError(404, "Company not found");
    }

    const withPolicy = policyEnabled();
    const scheduledQuery = {
      where: {
        trigger: "SCHEDULED",
        ...(companyId ? { companyId } : {}),
        company: memberCompany(req.auth!),
      },
      select: {
        id: true,
        name: true,
        trigger: true,
        schedule: true,
        scheduleTimeZone: true,
        scheduleMissedAt: true,
        enabled: true,
        lastRunAt: true,
        schedulePolicy: withPolicy,
        companyId: true,
        company: { select: { status: true } },
      },
      orderBy: { createdAt: "desc" },
    } satisfies Prisma.PipelineFindManyArgs;
    const pipelines = withPolicy
      ? await tenantTx(tx => tx.pipeline.findMany(scheduledQuery), { isolationLevel: "RepeatableRead" })
      : await prisma.pipeline.findMany(scheduledQuery);
    if (withPolicy) res.set("Cache-Control", "private, no-store");

    // Build a pipelineId → nextRun(epoch ms) map from the live schedulers.
    // Schedulers live on the dedicated pipeline-schedules queue (E4), not
    // runQueue.
    const schedulers = await scheduleQueue.getJobSchedulers(0, -1);
    const nextByKey = new Map<string, number | undefined>();
    for (const s of schedulers) {
      const key = s.key ?? s.id;
      if (key) nextByKey.set(key, s.next ?? undefined);
    }

    // OTO-06: for the person whose computer a schedule uses, the run to look at. Nobody else gets this field filled.
    const ownRuns = scheduleSessionsEnabled() ? await ownScheduleRuns(req.auth!, pipelines.map(p => p.id)) : null;
    const result = pipelines.map((p) => {
      const next = nextByKey.get(p.id);
      // A stale queue entry can outlive a cleared cron or workspace pause.
      const canDispatch = p.enabled && next != null && p.company?.status === "ACTIVE" &&
        p.schedule && cron.validate(p.schedule);
      return {
        id: p.id,
        name: p.name,
        companyId: p.companyId,
        schedule: p.schedule,
        enabled: p.enabled,
        ...(withPolicy ? scheduleFields(p, req.auth!.tenantId) : {}),
        // Queue registration describes dispatch, never a particular run or computer.
        scheduleExecution: canDispatch ? {
          dispatchHost: "server",
          serverOnlyRunsWithoutClients: true,
          computerStepsRequireConnection: true,
          assignedComputer: null,
        } : null,
        nextRunAt: p.enabled && next != null ? new Date(next).toISOString() : null,
        lastRunAt: p.lastRunAt ? p.lastRunAt.toISOString() : null,
        ...clockFields(p),
        ...(ownRuns ? { computerRun: ownRuns.get(p.id) ?? null } : {}),
      };
    });

    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/v1/pipelines
pipelineRouter.post("/", async (req, res, next) => {
  try {
    const { timeZone, ...data } = createSchema.parse(req.body);
    const zone = zoneToStore(timeZone, data.trigger);
    assertNoReservedStepNames(data.steps); // BRA-111b
    assertGatesCanBeKept(data.steps, data.pipelineType); // AJS-09
    // Verify company belongs to tenant
    const company = await prisma.company.findFirst({
      where: { id: data.companyId, ...memberCompany(req.auth!) },
    });
    if (!company) throw new AppError(404, "Company not found");
    await assertSeatToAutomate(req.auth!, data);

    // Manager agent must belong to the same company. The .superRefine
    // already enforced "managerAgentId present when HIERARCHICAL"; this
    // is the cross-tenant / cross-company defence-in-depth check.
    if (data.pipelineType === "HIERARCHICAL" && data.managerAgentId) {
      const manager = await prisma.agent.findFirst({
        where: { id: data.managerAgentId, companyId: data.companyId },
      });
      if (!manager) {
        throw new AppError(400, "managerAgentId does not belong to this company");
      }
    }

    // EKP-08: only people who may approve, and never the one a run by itself would answer for.
    await assertReviewersCanSign({ tenantId: req.auth!.tenantId, companyId: company.id, steps: data.steps, pipelineType: data.pipelineType, requester: null });
    assertNotOwnReviewer(req.auth!.userId, { trigger: data.trigger, enabled: true, steps: data.steps });

    const pipeline = await prisma.pipeline.create({ data: { ...data, ...zone, steps: data.steps as any } });

    // E4 — register the BullMQ schedule immediately so a runtime-created
    // SCHEDULED pipeline fires without waiting for a process restart (G1).
    if (pipeline.trigger === "SCHEDULED" && pipeline.enabled && pipeline.schedule) {
      await registerSchedule(pipeline);
    }
    if (pipeline.trigger === "SCHEDULED") await bindSchedule(req.auth!, pipeline);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "pipeline.create",
        resource: "pipeline",
        resourceId: pipeline.id,
      },
    });

    res.status(201).json({ ...publicPipeline(pipeline), ...clockFields(pipeline) });
  } catch (err) { next(err); }
});

/** MAL-02: the budget the run will be held to (a digest's own ceiling narrows it before execution); quote and consent read this one. */
const boundBudget = (pipeline: { config: unknown }, jobBudget: JobBudget | null | undefined): JobBudget | null | undefined => {
  const bound = digestRunBudget(pipeline.config, jobBudget);
  return bound.kind === "bound" ? bound.jobBudget as JobBudget : jobBudget;
};

// POST /api/v1/pipelines/:id/run — trigger a pipeline run
// A review client must get a 404 on pre-review servers. Never send it to
// a legacy run URL where unknown properties could be silently ignored.
const startPipeline = (reviewOnly: boolean, onComputer = false): import("express").RequestHandler => async (req, res, next) => {
  try {
    if (onComputer && !computerTargetEnabled()) throw new AppError(404, "Not found");
    const pipelineId = req.params.id as string;
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: pipelineId, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || !pipeline.company || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }

    // Stop new manual runs for paused/archived companies, not in-flight work.
    // DRAFT remains manually runnable; enabled controls automatic triggers.
    if (pipeline.company.status === "PAUSED" || pipeline.company.status === "ARCHIVED") {
      throw new AppError(409, "New runs are unavailable while the company is paused or archived.");
    }

    // EK4-04 (TEAM_SEATS): a member without a seat starts nothing. Before the quota claim.
    await assertSeat(req.auth!.tenantId, req.auth!.userId);

    // ── Empty-steps guard (E5/T2 — findings E5-IMP-05) ──────────────────
    // A pipeline with no materialized steps (e.g. a freshly-imported one that
    // couldn't synthesize any runnable step) would otherwise be enqueued,
    // loop over zero steps, and finalize as a SILENT COMPLETED — the "I ran
    // it and nothing happened" trap. Surface a visible 422 BEFORE claiming
    // quota so no Run is created and NO quota unit is consumed (adversarial
    // B5 — the atomic claim is not refunded).
    const stepCount = Array.isArray(pipeline.steps) ? (pipeline.steps as unknown[]).length : 0;
    if (stepCount === 0) {
      throw new AppError(
        422,
        "This import can't be run yet — it has no runnable steps. Materialize or edit its steps first.",
      );
    }

    // EKP-08: said before anything is paid for; the runner checks it again when the step is reached.
    // A paired review runs none of the steps.
    if (!reviewOnly) await assertReviewersCanSign({ tenantId: req.auth!.tenantId, companyId: pipeline.companyId, steps: pipeline.steps, pipelineType: pipeline.pipelineType, requester: req.auth!.userId });

    // KOD-02: a target sent to another route is refused, never dropped: the run would go to any computer or none.
    if (!onComputer && req.body?.targetComputerId !== undefined) throw new AppError(409, "Use run-on-computer");
    if (!onComputer && await onlyOnComputer(pipeline)) {
      throw new AppError(409, "This task runs on a computer. Start it with run-on-computer and choose the computer.", undefined, "COMPUTER_REQUIRED");
    }
    const target = onComputer ? launchTarget(req.body, pipeline) : null;

    // ── Optional job budget (BRA-P0-02c-1, ADR-0002) ─────────────────────
    // Validated BEFORE the quota claim: a malformed budget must not consume a
    // quota unit (the claim is not refunded). Absent/null → NULL (no limit).
    const parsedBudget = parseJobBudget(req.body?.budget);
    if (!parsedBudget.ok) {
      throw new AppError(400, `Invalid budget: ${parsedBudget.error}`);
    }
    // EK1-08: a playbook replays only as captured and never above its inherited cap (fail closed, before the quota claim).
    const askedBudget = await playbookReplayBudget(pipeline, parsedBudget.budget, req.auth!.tenantId);

    // MAL-02: with RUN_COST_CONSENT on, the request must echo the current
    // pre-run cost quote (POST /:id/cost-quote) as consent. Checked before the
    // quota claim and before any Run exists; a stale or missing consent gets
    // the fresh quote back so the client can show it again.
    // The run stores the budget that was approved: a digest ceiling raised or removed before the worker starts changes nothing.
    const jobBudget = runCostConsentEnabled() ? boundBudget(pipeline, askedBudget) : askedBudget;
    const approved = runCostConsentEnabled()
      ? await requireRunCostConsent(req.auth!, { pipelineId: pipeline.id, pipelineUpdatedAt: pipeline.updatedAt }, jobBudget, req.body?.costConsent)
      : null;

    // ── Atomic quota claim (ISS-010) ────────────────────────────────────
    // Single SQL statement claims one run from the meter or refuses if over
    // limit. Closes the read-then-write TOCTOU window that previously let
    // two concurrent POSTs at value=9, limit=10 both succeed.
    if (!reviewOnly && req.body?.pairedStep !== undefined) throw new AppError(409, "Use paired review");
    const paired = !reviewOnly ? null :
      await (await import("./paired-task")).preparePairedTask(req, pipeline);
    const sessionId = sessionRequest(req.body.workSessionId);
    const admit = async (tx?: Prisma.TransactionClient) => {
      const claim = tx ? await claimQuota(req.auth!.tenantId, "runs", tx) : await claimQuota(req.auth!.tenantId, "runs");
      if (!claim.claimed) {
        throw new AppError(429, `Monthly run limit reached (${claim.value}/${claim.limit}).${planLimitHint(claim.limit)}`);
      }
      return claim;
    };
    const data: Prisma.RunUncheckedCreateInput = {
      pipelineId: pipeline.id,
      status: "PENDING",
      trigger: "manual",
      input: target?.input ?? req.body.input ?? {},
      // Owner is the already-resolved Pipeline → Company (no extra query).
      tenantId: pipeline.company.tenantId,
      workspaceId: pipeline.companyId,
      // BRA-P1-06-N2: varsayılan owner = koşuyu başlatan kullanıcı.
      ownerUserId: req.auth!.userId,
      ...startConsent(req.auth!.userId, pipeline.steps),
      // AJS-12: the app says that this text came from outside (a shared draft); the run keeps that from its start on.
      ...foreignStart(req.body.input),
      ...paired?.data,
      ...(jobBudget ? { jobBudget: jobBudget as Prisma.InputJsonValue } : {}),
      ...(target ? { targetComputerId: target.computerId } : {}),
    };

    // ENT-06 b: with the flag on, the budget, the quota claim and the insert share one transaction, so a refused run writes
    // nothing. A paired review calls no tool and gets no budget.
    const source = process.env.RUN_BUDGET_SOURCE === "true" && !paired ? await import("../spend-cap/run-budget") : null;
    // MAL-02: an approved start does the same, so the run, its quota unit and its stored consent stand or fall together.
    const priorClaim = sessionId || paired || source || target || approved ? undefined : await admit();
    const create = async (tx?: Prisma.TransactionClient) => {
      // First: the spend store also locks the spend fence before the work session.
      const budget = tx && source ? await source.admitRunBudget(tx, { tenantId: req.auth!.tenantId, companyId: pipeline.companyId,
        pipeline, jobBudget: jobBudget ?? null }) : null;
      // The pipeline row before the quota meter, the scheduled tick's order.
      if (tx && (sessionId || source || target || approved)) {
        await lockSchedule(tx, { tenantId: req.auth!.tenantId, pipelineId, companyId: pipeline.companyId });
      }
      if (tx && target) {
        await sameWork(tx, req.auth!, pipeline, target);
        await holdTarget(tx, req.auth!, target.computerId);
      }
      // A computer takes work only from an open work session of its owner. The phone has none, so the launch opens one.
      const joined = sessionId ?? (tx && target ? (await changeWorkSession(tx, req.auth!, pipeline.companyId)).sessionId : undefined);
      if (tx && joined) await joinWorkSession(tx, req.auth!, pipeline.companyId, joined);
      const claim = priorClaim ?? await admit(tx);
      if (tx && process.env.MCP_RUN_AUTHORITY === "true") {
        const { markManualMcpStart } = await import("../marketplace/run-actor");
        await markManualMcpStart(tx, req.auth!.userId);
      }
      const run = await (tx ?? prisma).run.create({
        data: source && budget ? { ...data, budgetUsd: source.budgetUsdText(budget.micros) } : data,
      }).catch((err: unknown) => {
        if (paired && (err as { code?: string })?.code === "P2002")
          throw new AppError(409, "Paired step request already used");
        throw err;
      });
      if (tx && approved) await storeRunCostConsent(tx, req.auth!, run.id, approved);
      if (paired && tx) await logStart(tx, run.id, claim);
      if (tx && source && budget) await source.recordRunBudget(tx, { tenantId: req.auth!.tenantId, runId: run.id, actor: req.auth!.userId }, budget);
      return { run, claim };
    };
    const logStart = (db: Prisma.TransactionClient | typeof prisma, runId: string,
      claim: Awaited<ReturnType<typeof admit>>) => db.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "run.start",
        resource: "run",
        resourceId: runId,
        details: { pipelineId: pipeline.id, quotaClaimedValue: claim.value, quotaLimit: claim.limit,
          ...(approved ? { costConsent: { quoteId: approved.quoteId, upperBoundUsd: approved.upperBoundUsd, status: approved.status } } : {}),
          ...(target ? { computer: target.computerId.slice(-12) } : {}) },
      },
    });
    const { run, claim } = paired || sessionId || source || target || approved || process.env.MCP_RUN_AUTHORITY === "true"
      ? await tenantTx(create)
      : await create();

    if (paired) {
      const approvalId = await paired.issue().catch(async () => {
        // Transport or logging can fail after commit. Never undo a
        // committed assignment or retry an ambiguous delivery.
        await prisma.run.updateMany({
          where: { id: run.id, tenantId: req.auth!.tenantId, status: "WAITING_APPROVAL",
            approvals: { none: { tenantId: req.auth!.tenantId } } },
          data: { status: "CANCELLED", state: "CANCELLED", completedAt: new Date() },
        });
        throw new AppError(409, "Paired step review unavailable");
      });
      res.status(201).json({ runId: run.id, approvalId, reviewOnly: true });
      return;
    }
    await logStart(prisma, run.id, claim);
    // Enqueue run for BullMQ processing
    const jobId = await enqueueRun(run.id);

    res.status(201).json({ ...toPublicRun(run), ...(target ? { targetComputerId: target.computerId } : {}), jobId });
  } catch (err) { next(err); }
};
// POST /api/v1/pipelines/:id/cost-quote — MAL-02 pre-run cost quote. Read
// only: no quota claim, no Run, no provider call. Takes the same optional
// `budget` the run request will carry, applies the same playbook replay
// rules, and returns the upper limit (null when none exists, never zero).
const costQuoteLimiter = rateLimit({ windowMs: 60_000, maxRequests: 60, keyPrefix: "rl:pipeline:cost-quote" });
pipelineRouter.post("/:id/cost-quote", costQuoteLimiter, async (req, res, next) => {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id as string, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || !pipeline.company || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }
    const parsedBudget = parseJobBudget(req.body?.budget);
    if (!parsedBudget.ok) throw new AppError(400, `Invalid budget: ${parsedBudget.error}`);
    const jobBudget = await playbookReplayBudget(pipeline, parsedBudget.budget, req.auth!.tenantId);
    const quote = await readRunCostQuote(req.auth!, { pipelineId: pipeline.id, pipelineUpdatedAt: pipeline.updatedAt }, boundBudget(pipeline, jobBudget));
    res.json({ quote, consentRequired: runCostConsentEnabled() });
  } catch (err) { next(err); }
});

pipelineRouter.post("/:id/run", paidOnce("pipeline.run"), runTriggerLimiter, startPipeline(false));
pipelineRouter.post("/:id/paired-review", runTriggerLimiter, startPipeline(true));
pipelineRouter.post("/:id/run-on-computer", paidOnce("pipeline.run"), runTriggerLimiter, startPipeline(false, true)); // KOD-02: run/computer-target.md

// GET /api/v1/pipelines/:id/cost-estimate — approximate USD cost to run this
// pipeline once, using the tenant's configured AI provider/model.
//
// ⚠️ ESTIMATE ONLY. Derived from a baseline per-step token assumption (see
// lib/modelPricing.ts) and returned as a low–high range. The run's live
// `costUsd` (metered from real usage) is the source of truth — the UI labels
// this clearly as an estimate. Nobody else in the market shows a pre-run cost,
// so honesty here is the whole point.
pipelineRouter.get("/:id/cost-estimate", async (req, res, next) => {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }

    // Step count drives the estimate. HIERARCHICAL pipelines store an empty
    // steps array (the manager plans at runtime); fall back to a modest
    // assumption so the manager turn still shows a cost.
    const steps = Array.isArray(pipeline.steps) ? pipeline.steps : [];
    const stepCount =
      pipeline.pipelineType === "HIERARCHICAL"
        ? Math.max(steps.length, 3)
        : steps.length;

    // Read the tenant's configured provider/model. getTenantAIConfig throws
    // if nothing is configured AND no system key exists; treat that as
    // "can't estimate yet" rather than a hard error so the run button still
    // works (the estimate is advisory).
    let provider: AIProviderType = "ANTHROPIC";
    let model = env.CLAUDE_MODEL;
    let configured = true;
    try {
      const cfg = await getTenantAIConfig(req.auth!.tenantId);
      provider = cfg.provider;
      model = cfg.model;
    } catch {
      configured = false;
    }

    const estimate = estimatePipelineCostUsd(stepCount, provider, model);

    res.json({
      stepCount: estimate.stepCount,
      provider: estimate.provider,
      model: estimate.model,
      lowUsd: estimate.lowUsd,
      highUsd: estimate.highUsd,
      perStepUsd: estimate.perStepUsd,
      // Flags the UI uses to phrase the label honestly.
      isEstimate: true,
      isFree: estimate.isFree,
      unknownModel: estimate.unknownModel,
      configured,
    });
  } catch (err) { next(err); }
});

// GET /api/v1/pipelines/:id — get pipeline by ID
pipelineRouter.get("/:id", async (req, res, next) => {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true, runs: { where: notAnchorRun, orderBy: { createdAt: "desc" }, take: 10 } },
    });
    if (!pipeline || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }
    // AJS-09: absent while the switch is off, so the editor offers no gate that nothing would keep.
    res.json({ ...publicPipeline(pipeline), ...clockFields(pipeline), ...(isMilestoneEvidenceGateEnabled() ? { stageGates: true } : {}), ...(isOrderedReviewGateEnabled() ? { stepReviewers: true, stepsRevision: stepsRevision(pipeline.steps) } : {}), ...computerTaskField(pipeline), runs: pipeline.runs?.map(run => toPublicRun(publicRun(run))), company: toPublicCompany(pipeline.company) });
  } catch (err) { next(err); }
});

// GET /api/v1/pipelines/:id/reviewers — EKP-08: who can be chosen as a reviewer of a step (docs/ordered-review.md). 404
// while ORDERED_REVIEW_GATE is OFF. The same people and names GET /companies/:id/members shows.
pipelineRouter.get("/:id/reviewers", async (req, res, next) => {
  try {
    if (!isOrderedReviewGateEnabled()) throw new AppError(404, "Not found");
    const pipeline = await prisma.pipeline.findFirst({
      where: { id: req.params.id, company: memberCompany(req.auth!) }, select: { companyId: true, steps: true },
    });
    if (!pipeline) throw new AppError(404, "Pipeline not found");
    res.json(await reviewerChoice(req.auth!.tenantId, pipeline.companyId, pipeline.steps));
  } catch (err) { next(err); }
});

// PATCH /api/v1/pipelines/:id/digest — SOH-09 b: mark a digest and set its ceiling (ADMIN+, own auth marker).
pipelineRouter.use(digestRouter);
pipelineRouter.use(computerScopeRouter); // BIL-02: own auth, 404 while COMPUTER_ACTIONS is off

// PATCH /api/v1/pipelines/:id/budget — AJS-03: the authorized source of the
// optional project monthly budget (Pipeline.config.monthlyBudgetUsd). ADMIN+
// (billing:budget, same bar as the company and tenant budgets), company
// membership required. The value and its audit record are written in ONE
// transaction; the spend store enforces a stored budget only when it equals the
// latest audit record (modules/spend-cap/scope-limits.ts). null clears it.
// Optional `expectedMonthlyBudgetUsd` (number, or null = no limit): written only
// while the stored limit still equals it, else 409 BUDGET_CHANGED.
const projectBudgetSchema = z.object({
  monthlyBudgetUsd: z.unknown().refine((v) => v !== undefined, "monthlyBudgetUsd is required"),
  expectedMonthlyBudgetUsd: z.unknown().optional(),
}).strict();
pipelineRouter.patch("/:id/budget", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const body = projectBudgetSchema.parse(req.body ?? {});
    const value = parseBudget(body.monthlyBudgetUsd);
    if (value === false) throw new AppError(400, "monthlyBudgetUsd must be null or a number between 0 and 1000000 with at most 2 decimals");
    const expected = expectedBudget(req.body);
    const auth = req.auth!;
    // Same optimistic pattern as the company budget: READ COMMITTED, retry on a concurrent write.
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await tenantTx(async (tx) => {
        const existing = await tx.pipeline.findFirst({
          where: { id: req.params.id, company: memberCompany(auth) },
          select: { id: true, config: true, updatedAt: true },
        });
        if (!existing) throw new AppError(404, "Pipeline not found");
        const base = existing.config && typeof existing.config === "object" && !Array.isArray(existing.config)
          ? { ...(existing.config as Record<string, unknown>) } : {};
        assertExpectedBudget(base[PROJECT_BUDGET_KEY], expected);
        if (value === null) delete base[PROJECT_BUDGET_KEY]; else base[PROJECT_BUDGET_KEY] = value;
        const result = await tx.pipeline.updateMany({
          where: { id: existing.id, updatedAt: existing.updatedAt, company: memberCompany(auth) },
          data: { config: base as Prisma.InputJsonValue },
        });
        if (result.count !== 1) return false;
        await tx.activityLog.create({ data: {
          tenantId: auth.tenantId, actor: auth.userId, action: PROJECT_BUDGET_ACTION,
          resource: "pipeline", resourceId: existing.id, details: { [PROJECT_BUDGET_KEY]: value },
        } });
        return true;
      });
      if (!saved) continue;
      res.json({ success: true, monthlyBudgetUsd: value });
      return;
    }
    throw new AppError(409, "Pipeline was modified concurrently; retry");
  } catch (err) { next(err); }
});

// PATCH /api/v1/pipelines/:id — update pipeline
pipelineRouter.patch("/:id", async (req, res, next) => {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }

    const { stepsRevision: read, timeZone, ...patchData } = updatePipelineSchema.parse(req.body);
    const zone = zoneToStore(timeZone, patchData.trigger ?? pipeline.trigger);
    if (patchData.steps !== undefined) assertStepsUnchanged(read, pipeline.steps); // EKP-08
    assertNoReservedStepNames(patchData.steps); // BRA-111b
    assertPlaybookEdit(pipeline.config, patchData); // EK1-08: a playbook stays MANUAL and frozen
    assertGatesCanBeKept(patchData.steps, pipeline.pipelineType); // AJS-09
    await assertSeatToAutomate(req.auth!, { trigger: patchData.trigger ?? pipeline.trigger, enabled: patchData.enabled ?? pipeline.enabled });

    const result = { trigger: patchData.trigger ?? pipeline.trigger, enabled: patchData.enabled ?? pipeline.enabled, steps: patchData.steps ?? pipeline.steps };
    const alone = startsAlone(pipeline, result);
    if (patchData.steps !== undefined || alone) {
      await assertReviewersCanSign({ tenantId: req.auth!.tenantId, companyId: pipeline.companyId, steps: result.steps, before: alone ? undefined : pipeline.steps, pipelineType: pipeline.pipelineType, requester: null });
    }
    assertNotOwnReviewer(req.auth!.userId, result);

    // SOH-09 b: a digest cannot be moved to a schedule that fires more often than a digest may run.
    if (patchData.trigger !== undefined || patchData.schedule !== undefined || timeZone !== undefined) {
      assertDigestSchedule({ config: pipeline.config, trigger: patchData.trigger ?? pipeline.trigger, schedule: patchData.schedule ?? pipeline.schedule, scheduleTimeZone: pipeline.scheduleTimeZone, ...zone });
    }

    // D4 — revision history. When the patch changes `steps`, snapshot the
    // PREVIOUS steps into activity_log so the edit is reversible. No new table:
    // activity_log already exists and is tenant-scoped + indexed by resourceId.
    const reviewing = isOrderedReviewGateEnabled();
    const stepsChanged =
      patchData.steps !== undefined &&
      (reviewing ? !sameSteps(patchData.steps, pipeline.steps ?? []) : JSON.stringify(patchData.steps) !== JSON.stringify(pipeline.steps ?? []));

    // EKP-08: the steps, who changed them and the check above count together: nothing may have changed since the read.
    const update = { where: { id: pipeline.id, company: { tenantId: req.auth!.tenantId }, ...(reviewing ? { updatedAt: pipeline.updatedAt } : {}) }, data: { ...patchData, ...zone, steps: patchData.steps as any } };
    const record = { data: { tenantId: req.auth!.tenantId, actor: req.auth!.userId, action: "pipeline.update", resource: "pipeline", resourceId: pipeline.id } };
    const revision = { data: {
      tenantId: req.auth!.tenantId,
      actor: req.auth!.userId,
      action: "pipeline.revision",
      resource: "pipeline",
      resourceId: pipeline.id,
      details: {
        // The steps as they were BEFORE this edit — what "Restore" reverts to.
        previousSteps: pipeline.steps ?? [],
        stepCountBefore: Array.isArray(pipeline.steps) ? pipeline.steps.length : 0,
        stepCountAfter: Array.isArray(patchData.steps) ? patchData.steps.length : 0,
        at: new Date().toISOString(),
      } as any,
    } };
    // EKP-03 c: a member's key trusts this record to know who changed the plan, so both commit together.
    const revisionInTx = stepsChanged && (memberKeysOn() || reviewing);
    const updated = policyEnabled() || revisionInTx || reviewing ? await tenantTx(async tx => {
      if (policyEnabled()) await checkScheduleEdit(tx, req.auth!, pipeline);
      const row = await tx.pipeline.update(update).catch((err: unknown) => {
        throw reviewing && (err as { code?: unknown } | null)?.code === "P2025" ? stepsChangedError() : err;
      });
      if (reviewing) await tx.activityLog.create(record);
      if (revisionInTx) await tx.activityLog.create(revision);
      if (stepsChanged && memberKeysOn()) {
        await carryPlanConsent(tx, { tenantId: req.auth!.tenantId, pipelineId: pipeline.id, before: pipeline.steps, after: row.steps }, req.auth!.userId);
      }
      return row;
    }) : await prisma.pipeline.update(update);

    // E4 — reconcile the BullMQ schedule against the RESULTING state (G1/G3).
    // registerSchedule is idempotent (jobSchedulerId=pipeline.id), so a PATCH
    // that changes the cron pattern updates in place; anything that leaves the
    // pipeline non-schedulable (disabled, trigger away from SCHEDULED, or
    // schedule cleared) tears the scheduler down.
    if (updated.trigger === "SCHEDULED" && updated.enabled && updated.schedule) {
      await registerSchedule(updated);
    } else {
      await removeSchedule(updated.id);
    }
    // OTO-06: who sets a schedule up (or switches it on again) is the one whose computer it may use.
    if (patchData.steps !== undefined || patchData.trigger !== undefined || patchData.schedule !== undefined || timeZone !== undefined || patchData.enabled === true) {
      // By content: the database returns the keys of a step in its own order, which `stepsChanged` reads as a change.
      const changed = definitionOf(updated) !== definitionOf(pipeline) || updated.trigger !== pipeline.trigger || (updated.enabled && !pipeline.enabled);
      await bindSchedule(req.auth!, updated, changed ? "save" : "keep");
    }

    if (stepsChanged && !revisionInTx) await prisma.activityLog.create(revision);

    if (!reviewing) await prisma.activityLog.create(record);

    res.json({ ...publicPipeline(updated), ...clockFields(updated), ...(reviewing ? { stepsRevision: stepsRevision(updated.steps) } : {}) });
  } catch (err) { next(err); }
});

// GET /api/v1/pipelines/:id/revisions — recent step-snapshots (D4).
// Reads activity_log "pipeline.revision" rows for this pipeline and returns the
// last ~10 prior step snapshots, newest first. Each entry is a restore point.
pipelineRouter.get("/:id/revisions", async (req, res, next) => {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }

    const logs = await prisma.activityLog.findMany({
      where: {
        tenantId: req.auth!.tenantId,
        action: "pipeline.revision",
        resource: "pipeline",
        resourceId: pipeline.id,
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    });

    const revisions = logs.map((log) => {
      const details =
        log.details && typeof log.details === "object" && !Array.isArray(log.details)
          ? (log.details as Record<string, unknown>)
          : {};
      const prev = details.previousSteps;
      return {
        id: log.id,
        actor: log.actor,
        createdAt: log.createdAt,
        stepCountBefore: typeof details.stepCountBefore === "number" ? details.stepCountBefore : undefined,
        stepCountAfter: typeof details.stepCountAfter === "number" ? details.stepCountAfter : undefined,
        // The snapshot the caller would restore to.
        steps: Array.isArray(prev) ? prev : [],
      };
    });

    res.json({ revisions });
  } catch (err) { next(err); }
});

const restoreRevisionSchema = z
  .object({
    revisionId: z.string().optional(),
    index: z.number().int().min(0).optional(),
  })
  .refine((v) => v.revisionId !== undefined || v.index !== undefined, {
    message: "Provide a revisionId or an index",
  });

// POST /api/v1/pipelines/:id/revisions/restore — revert steps to a snapshot (D4).
// Body: { revisionId } or { index } (0 = most recent revision). Sets
// pipeline.steps back to that snapshot and logs a NEW revision (snapshotting the
// current steps first) so the restore is itself reversible.
pipelineRouter.post("/:id/revisions/restore", async (req, res, next) => {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }

    const body = restoreRevisionSchema.parse(req.body);
    assertPlaybookEdit(pipeline.config, { steps: body }); // EK1-08: a playbook's steps are frozen
    await assertSeatToAutomate(req.auth!, pipeline);

    const logs = await prisma.activityLog.findMany({
      where: {
        tenantId: req.auth!.tenantId,
        action: "pipeline.revision",
        resource: "pipeline",
        resourceId: pipeline.id,
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    });

    const target =
      body.revisionId !== undefined
        ? logs.find((l) => l.id === body.revisionId)
        : logs[body.index!];
    if (!target) throw new AppError(404, "Revision not found");

    const details =
      target.details && typeof target.details === "object" && !Array.isArray(target.details)
        ? (target.details as Record<string, unknown>)
        : {};
    const snapshot = Array.isArray(details.previousSteps) ? details.previousSteps : null;
    if (!snapshot) throw new AppError(422, "This revision has no step snapshot to restore");
    // BRA-111b: an older snapshot may predate the reserved-name rule; restoring must not bring such a name back.
    assertNoReservedStepNames(snapshot);
    // EKP-08: nor a reviewer who may not approve any more.
    await assertReviewersCanSign({ tenantId: req.auth!.tenantId, companyId: pipeline.companyId, steps: snapshot, pipelineType: pipeline.pipelineType, requester: null });
    assertNotOwnReviewer(req.auth!.userId, { trigger: pipeline.trigger, enabled: pipeline.enabled, steps: snapshot });

    // Snapshot the CURRENT steps as a new revision so the restore is reversible,
    // then apply the chosen snapshot — both in one transaction.
    const restored = await tenantTx(async (tx) => {
      await checkScheduleEdit(tx, req.auth!, pipeline);
      await tx.activityLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          actor: req.auth!.userId,
          action: "pipeline.revision",
          resource: "pipeline",
          resourceId: pipeline.id,
          details: {
            previousSteps: pipeline.steps ?? [],
            stepCountBefore: Array.isArray(pipeline.steps) ? pipeline.steps.length : 0,
            stepCountAfter: snapshot.length,
            at: new Date().toISOString(),
            restoredFrom: target.id,
          } as any,
        },
      });
      const reviewing = isOrderedReviewGateEnabled(); // EKP-08: as in the save above
      const updated = await tx.pipeline.update({
        where: { id: pipeline.id, company: { tenantId: req.auth!.tenantId }, ...(reviewing ? { updatedAt: pipeline.updatedAt } : {}) },
        data: { steps: snapshot as any },
      }).catch((err: unknown) => { throw reviewing && (err as { code?: unknown } | null)?.code === "P2025" ? stepsChangedError() : err; });
      await carryPlanConsent(tx, { tenantId: req.auth!.tenantId, pipelineId: pipeline.id, before: pipeline.steps, after: snapshot }, req.auth!.userId);
      await tx.activityLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          actor: req.auth!.userId,
          action: "pipeline.revision.restore",
          resource: "pipeline",
          resourceId: pipeline.id,
          details: { restoredFrom: target.id, stepCount: snapshot.length } as any,
        },
      });
      return updated;
    });

    await bindSchedule(req.auth!, restored);
    res.json({ ...publicPipeline(restored), ...clockFields(restored) });
  } catch (err) { next(err); }
});

pipelineRouter.put("/:id/schedule/failure-policy", async (req, res, next) => {
  try {
    const result = await configureSchedule(req.auth!, req.params.id, req.body);
    res.set("Cache-Control", "private, no-store");
    res.json(result);
  } catch (err) { next(err); }
});

// POST /api/v1/pipelines/:id/schedule/pause|resume — BRA-P1-04b.
// Pause = enabled:false + tear the BullMQ scheduler down; resume = enabled:true
// + re-register it. Both are idempotent (repeat → 200, same state). Only a
// SCHEDULED pipeline with a valid cron has a schedule to pause/resume (else
// 409). Tenant isolation mirrors the other :id routes (foreign → 404).
async function setScheduleEnabled(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
  enable: boolean,
) {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id as string, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || !pipeline.company || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }
    if (pipeline.trigger !== "SCHEDULED" || !pipeline.schedule || !cron.validate(pipeline.schedule)) {
      throw new AppError(409, "Pipeline has no registered schedule");
    }

    // Ordering (BRA-P1-04b review):
    //  - resume: register FIRST; if it throws the DB is untouched (enabled keeps
    //    its old value, so DB never claims "running" without a scheduler).
    //  - pause: DB false FIRST, then removeSchedule. If removeSchedule throws the
    //    response is 500 but enabled=false already holds (safe direction: the
    //    tick re-checks enabled and no-ops) and an idempotent retry completes it.
    if (enable) await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS)
    if (enable) { // EKP-08
      assertNotOwnReviewer(req.auth!.userId, { ...pipeline, enabled: true });
      if (!pipeline.enabled) await assertReviewersCanSign({ tenantId: req.auth!.tenantId, companyId: pipeline.companyId, steps: pipeline.steps, pipelineType: pipeline.pipelineType, requester: null });
    }
    if (policyEnabled() && enable) await tenantTx(tx => checkScheduleEdit(tx, req.auth!, pipeline));
    if (enable) {
      await registerSchedule({ id: pipeline.id, schedule: pipeline.schedule, scheduleTimeZone: pipeline.scheduleTimeZone });
    }
    // Tenant-scoped write: id alone is never enough.
    const update = {
      where: { id: pipeline.id, company: memberCompany(req.auth!) },
      data: { enabled: enable },
    };
    const { count } = policyEnabled() ? await tenantTx(async tx => {
      await checkScheduleEdit(tx, req.auth!, pipeline);
      return tx.pipeline.updateMany({ ...update, where: { ...update.where, trigger: "SCHEDULED", schedule: pipeline.schedule, scheduleTimeZone: pipeline.scheduleTimeZone } });
    }) : await prisma.pipeline.updateMany(update);
    if (count === 0) {
      throw new AppError(404, "Pipeline not found");
    }
    if (!enable) {
      await removeSchedule(pipeline.id);
    } else {
      await bindSchedule(req.auth!, pipeline, pipeline.enabled ? "keep" : "save");
    }

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: enable ? "pipeline.schedule.resume" : "pipeline.schedule.pause",
        resource: "pipeline",
        resourceId: pipeline.id,
        details: { wasEnabled: pipeline.enabled },
      },
    });

    res.json({ id: pipeline.id, enabled: enable, schedule: pipeline.schedule });
  } catch (err) { next(err); }
}

pipelineRouter.post("/:id/schedule/pause", (req, res, next) => setScheduleEnabled(req, res, next, false));
pipelineRouter.post("/:id/schedule/resume", (req, res, next) => setScheduleEnabled(req, res, next, true));

// DELETE /api/v1/pipelines/:id — delete pipeline
pipelineRouter.delete("/:id", async (req, res, next) => {
  try {
    const pipeline = await prisma.pipeline.findUnique({
      where: { id: req.params.id, company: memberCompany(req.auth!) },
      include: { company: true },
    });
    if (!pipeline || pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Pipeline not found");
    }

    // LOCK ORDER (BRA-227 PR-1b(b), -4): decide and /stop take approval -> run. The delete cascades pipeline -> run ->
    // approval, so a decide holding its approval row while it locks the run used to deadlock against it (40P01, 500).
    // The pipeline's approval rows are locked FIRST (id order), then the delete cascades; result and data are unchanged.
    await tenantTx(async (tx) => {
      await tx.$queryRaw`SELECT a.id FROM approvals a JOIN runs r ON r.id = a.run_id WHERE r.pipeline_id = ${pipeline.id} ORDER BY a.id FOR UPDATE OF a`;
      await checkScheduleEdit(tx, req.auth!, pipeline);
      await tx.pipeline.delete({ where: { id: pipeline.id, company: memberCompany(req.auth!) } });
    });

    // E4 — tear down the BullMQ schedule so a deleted pipeline's scheduler
    // doesn't keep firing ticks that create runs against a now-invalid FK
    // (G1/SCHED-04). Safe no-op when the pipeline had no scheduler.
    await removeSchedule(pipeline.id);

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "pipeline.delete",
        resource: "pipeline",
        resourceId: pipeline.id,
      },
    });

    res.json({ success: true });
  } catch (err) { next(err); }
});
