import { z } from "zod";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { zodIssueSummary } from "../../lib/validation-log";
import { getToolCallContext } from "../../lib/tool-call-context";
import {
  IMAGE_DEFAULT_SIZE, IMAGE_TIMEOUT_MS, SPEECH_TIMEOUT_MS, VIDEO_TIMEOUT_MS,
  callProvider, estimateImageUsd, estimateResearchUsd, estimateSpeechUsd, estimateVideoUsd,
  normalizeImageInput, normalizeResearchInput, normalizeSpeechInput, normalizeVideoInput, readProviderJson,
} from "./paid-tools";

export interface ToolMeta {
  requiresApproval: boolean;
  riskLevel: "low" | "medium" | "high";
  rateLimit?: number; // max calls per minute
  /**
   * Mid-run human-in-the-loop interrupt. "INPUT" = ask_user: the executor
   * pauses the run (creates an INPUT approval, drives it to WAITING_APPROVAL,
   * pushes) exactly like the spend gate; the operator's answer resumes it.
   */
  interrupt?: "INPUT";
  /**
   * SEC-BRA-06c: the executors (governed AND ungoverned) overwrite
   * `input.tenantId` with the ACTING tenant after id validation. The handler
   * then scopes its write by tenant (TOCTOU-safe) and refuses when absent.
   */
  injectTenantId?: boolean;
  /**
   * Graduated autonomy (Feature D6). When true, this tool spends real money
   * (ad budgets, paid telephony, etc.) and ALWAYS requires an approval row —
   * CLAUDE.md rule #3 is inviolable, so even an AUTONOMOUS agent is gated here.
   * Defaults to `requiresApproval` when unset, so legacy spend tools stay
   * money-gated without per-tool edits.
   */
  moneyTouching?: boolean;
  /**
   * Control of a CONNECTED external automation (n8n / Make / Zapier). Like
   * `interrupt`, the executor intercepts this BEFORE the spend gate: it opens
   * an EXTERNAL_CONTROL approval carrying the intent and pauses the run; the
   * decide handler runs the action on approve. `moneyTouching` stays a
   * defence-in-depth fallback so the call is never ungated if the branch is
   * bypassed.
   */
  externalControl?: boolean;
  /**
   * BRA-P1-03c: ALWAYS needs a human approval row, at every autonomy level
   * (like money). Set by the executor for deploy / merge style tools even
   * when DEPLOY_MERGE_TOOLS_ENABLED is on — founder-approval requirement.
   */
  alwaysRequiresApproval?: boolean;
  /**
   * BRA-111 (Orchestration decision 2026-12-02): the tool makes a PAID call to an outside provider with the
   * company's own key (image / video / voice generation, deep web research) but is not money-gated, budgeted or
   * rate-limited. A hierarchical (manager / worker) loop REFUSES it, as live (v0.2.7) did, until BRA-213 / BRA-214
   * govern it. Refused in every loop (hierarchical since BRA-111, sequential since BRA-214(a)) until BRA-214(b).
   * BRA-227 PR-4b: the refusal lifts ONLY in a sequential, governed step with EXACT_ACTION_APPROVAL on, an `estimateCostUsd` and a budget
   * share (tool-executor.ts, `paidRefusalLifted`); then the approval grant, budget, minute limit and run-time gates of the PR-4a core
   * govern the call. Hierarchical loops, the ungoverned paths and flag-off runs keep the refusal text for text.
   */
  paidExternalCall?: boolean;
  /**
   * BRA-227 PR-3: a PAID tool declares a deterministic UPPER BOUND of what one call costs, in USD, from its input. Only with
   * EXACT_ACTION_APPROVAL on does the executor act on it: the estimate becomes the approval's amount (and so part of the action
   * hash), is checked against the remaining budget before the grant is spent, and is recorded before the handler runs. A throw
   * or a result that is not a finite non-negative number refuses the call. No tool sets it yet (PR-4 wires the four paid tools).
   */
  estimateCostUsd?: (input: unknown) => number;
  /**
   * BRA-227 PR-4b: who pays a paid call, written on its spend row: "tenant" = the company's own provider key, "platform" = the platform's
   * key (web_research_deep's search key). A paid tool that sets neither keeps the PR-4a label "platform"; any other value refuses.
   */
  paidBy?: "tenant" | "platform";
}

export type AgentAutonomyLevel = "SUPERVISED" | "BALANCED" | "AUTONOMOUS";

/**
 * Does this tool spend real money? Money-touching tools are gated by an
 * approval at every autonomy level (rule #3). When a tool doesn't set the flag
 * explicitly we fall back to `requiresApproval`, which historically marked the
 * spend tools (ad_spend, voice_call) — so the safe default is "treat an
 * approval-required tool as money-touching".
 */
export function isMoneyTouching(meta: ToolMeta | undefined): boolean {
  if (!meta) return false;
  return meta.moneyTouching ?? meta.requiresApproval;
}

/**
 * Core autonomy decision (pure — unit-tested). Given a tool's meta and the
 * acting agent's autonomy level, decide whether the executor must create an
 * approval row before running the handler.
 *
 *   - Money-touching tools  → ALWAYS true (rule #3, inviolable).
 *   - SUPERVISED → pause on any tool that has a side effect: `requiresApproval`
 *                  OR a non-low risk level. (Pure read/generate tools are low
 *                  risk and run freely — the agent loop would stall otherwise.)
 *   - BALANCED   → pause on spend + risky tools. This reproduces the historical
 *                  behaviour, where only `requiresApproval` tools paused; we
 *                  also catch high-risk tools that forgot the flag.
 *   - AUTONOMOUS → never pause for routine tools; only money + the five
 *                  risk-stops (enforced elsewhere) gate the run.
 */
export function requiresApprovalForAutonomy(
  meta: ToolMeta | undefined,
  autonomy: AgentAutonomyLevel,
): boolean {
  // Rule #3: money is always gated, no matter the autonomy level.
  if (isMoneyTouching(meta)) return true;
  if (!meta) return false;
  // BRA-P1-03c: deploy / merge tools are approval-gated even when AUTONOMOUS.
  if (meta.alwaysRequiresApproval) return true;

  switch (autonomy) {
    case "AUTONOMOUS":
      // Only money (handled above) + risk-stops gate an autonomous agent.
      return false;
    case "BALANCED":
      // Spend + risky tools. requiresApproval covers the declared spend/action
      // tools; high risk catches anything dangerous that omitted the flag.
      return meta.requiresApproval || meta.riskLevel === "high";
    case "SUPERVISED":
    default:
      // Pause on every side-effecting action — approval-required OR any
      // medium/high risk tool. Low-risk read/generate tools still run.
      return meta.requiresApproval || meta.riskLevel !== "low";
  }
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (input: unknown) => Promise<unknown>;
  meta?: ToolMeta;
  /**
   * Connector (MCP) tools only: the UNPREFIXED remote name and UNTRUNCATED
   * remote description, so classification never sees the connector name
   * prefix or the 1000-char display truncation.
   */
  remote?: { name: string; description?: string; connectorSlug?: string; connectorName?: string; declaredCapability?: string };
}

/**
 * Tool definition with a Zod schema for runtime input validation (ISS-007).
 *
 * Claude's tool input_schema is only a *prompt-level* hint — the API does
 * not enforce it, so a hallucinated `companyId: 12345` (number) or an empty
 * `email: ""` will land in the handler unchecked. Zod parses every call,
 * fails closed with a structured error, and gives the handler a strongly
 * typed input.
 */
export interface ZodToolDefinition<T> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  zodSchema: z.ZodType<T>;
  handler: (input: T) => Promise<unknown>;
  meta?: ToolMeta;
}

const toolRegistry = new Map<string, ToolDefinition>();

export function registerTool(tool: ToolDefinition) {
  toolRegistry.set(tool.name, tool);
  logger.debug({ tool: tool.name }, "Tool registered");
}

/**
 * Register a tool whose input is validated by a Zod schema before the
 * handler runs. Validation failures return a FAILED status with a
 * structured error message — never throws into the agent loop.
 */
export function registerZodTool<T>(tool: ZodToolDefinition<T>) {
  registerTool({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    handler: async (rawInput) => {
      const parsed = tool.zodSchema.safeParse(rawInput);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
          .join("; ");
        // Field names + codes only; messages can echo the rejected input (M-35).
        logger.warn({ tool: tool.name, issues: zodIssueSummary(parsed.error.issues) }, "Tool input validation failed");
        return {
          error: `Invalid input for ${tool.name}: ${issues}`,
          status: "FAILED",
        };
      }
      return tool.handler(parsed.data);
    },
    meta: tool.meta,
  });
}

export function getTool(name: string): ToolDefinition | undefined {
  return toolRegistry.get(name);
}

export function getToolMeta(name: string): ToolMeta | undefined {
  return toolRegistry.get(name)?.meta;
}

export function getToolNames(): string[] {
  return Array.from(toolRegistry.keys());
}

export function getToolsForAgent(allowedNames: string[]): ToolDefinition[] {
  return allowedNames
    .map((name) => toolRegistry.get(name))
    .filter((t): t is ToolDefinition => t !== undefined);
}

// ─── CONTENT TOOLS ───────────────────────────────────────

registerTool({
  name: "generate_post",
  description:
    "Generate a social media post for a given platform and topic. Returns the post text, hashtags, and metadata.",
  inputSchema: {
    type: "object" as const,
    properties: {
      platform: {
        type: "string",
        enum: ["tiktok", "linkedin", "twitter"],
        description: "Target social media platform",
      },
      topic: { type: "string", description: "Topic or theme for the post" },
      tone: {
        type: "string",
        enum: ["professional", "casual", "humorous", "inspirational"],
        description: "Desired tone of the post",
      },
      language: { type: "string", description: "Language code (e.g. tr, en)", default: "en" },
    },
    required: ["platform", "topic"],
  },
  handler: async (input) => {
    const { platform, topic, tone, language } = input as {
      platform: string;
      topic: string;
      tone?: string;
      language?: string;
    };
    // The actual content will be generated by Claude in the agent loop.
    // This tool signals the agent's intent to create a post.
    return {
      status: "generated",
      platform,
      topic,
      tone: tone ?? "professional",
      language: language ?? "en",
      note: "Post content should be provided in the agent's response text.",
    };
  },
});

const CreateDraftInput = z.object({
  companyId: z.string().min(1).max(200),
  type: z.enum(["SOCIAL_POST", "EMAIL", "BLOG_POST", "AD_COPY", "VIDEO_SCRIPT"]),
  title: z.string().min(1).max(500),
  body: z.string().min(1).max(50_000),
  channel: z.string().max(100).optional(),
  hashtags: z.array(z.string().max(140)).max(50).optional(),
});

registerZodTool({
  name: "create_draft",
  description:
    "Save a content draft to the database for review before publishing. Returns the draft ID.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      type: {
        type: "string",
        enum: ["SOCIAL_POST", "EMAIL", "BLOG_POST", "AD_COPY", "VIDEO_SCRIPT"],
      },
      title: { type: "string", description: "Draft title" },
      body: { type: "string", description: "Draft body content" },
      channel: { type: "string", description: "Target channel (tiktok, linkedin, etc.)" },
      hashtags: {
        type: "array",
        items: { type: "string" },
        description: "Hashtags for the post",
      },
    },
    required: ["companyId", "type", "title", "body"],
  },
  zodSchema: CreateDraftInput,
  handler: async ({ companyId, type, title, body, channel, hashtags }) => {
    // Resolve company: try by ID first, then by slug
    let resolvedCompanyId = companyId;
    const companyById = await prisma.company.findUnique({ where: { id: companyId } }).catch(() => null);
    if (!companyById) {
      const companyBySlug = await prisma.company.findFirst({ where: { slug: companyId } });
      if (companyBySlug) {
        resolvedCompanyId = companyBySlug.id;
      } else {
        return { error: `Company not found: ${companyId}`, status: "FAILED" };
      }
    }

    const draft = await prisma.draft.create({
      data: {
        companyId: resolvedCompanyId,
        type: type as any,
        title,
        content: { body, hashtags: hashtags ?? [] },
        channel,
        status: "PENDING",
      },
    });

    logger.info({ draftId: draft.id, type, channel }, "Draft created via tool");
    return { draftId: draft.id, status: "PENDING", title };
  },
});

registerTool({
  name: "schedule_content",
  description: "Schedule a draft for publishing at a specific time.",
  inputSchema: {
    type: "object" as const,
    properties: {
      draftId: { type: "string", description: "Draft ID to schedule" },
      publishAt: { type: "string", description: "ISO 8601 datetime for publishing" },
    },
    required: ["draftId", "publishAt"],
  },
  handler: async (input) => {
    const { draftId, publishAt } = input as { draftId: string; publishAt: string };

    const existing = await prisma.draft.findUnique({ where: { id: draftId } });
    if (!existing) {
      return { error: `Draft not found: ${draftId}`, status: "FAILED" };
    }

    const draft = await prisma.draft.update({
      where: { id: draftId },
      data: {
        scheduledAt: new Date(publishAt),
        status: "APPROVED",
      },
    });

    return { draftId: draft.id, scheduledAt: draft.scheduledAt, status: "APPROVED" };
  },
});

registerTool({
  name: "analyze_trends",
  description:
    "Analyze current trending topics for a given platform and niche. Returns top trends with engagement data.",
  inputSchema: {
    type: "object" as const,
    properties: {
      platform: { type: "string", enum: ["tiktok", "linkedin", "twitter"] },
      niche: { type: "string", description: "Industry or niche to analyze" },
      region: { type: "string", description: "Region code (e.g. TR, US)", default: "US" },
    },
    required: ["platform", "niche"],
  },
  handler: async (input) => {
    const { platform, niche, region } = input as {
      platform: string;
      niche: string;
      region?: string;
    };
    // In production, this would call platform APIs or scraping services.
    // For now, returns a structured response that the agent can work with.
    return {
      platform,
      niche,
      region: region ?? "US",
      analyzedAt: new Date().toISOString(),
      trends: [
        { topic: `${niche} trends`, score: 0.85, rising: true },
        { topic: `AI in ${niche}`, score: 0.78, rising: true },
        { topic: `${niche} tips`, score: 0.72, rising: false },
      ],
      note: "Trend data is placeholder — integrate platform APIs for real data.",
    };
  },
});

// ─── ANALYTICS TOOLS ─────────────────────────────────────

registerTool({
  name: "fetch_metrics",
  description:
    "Fetch performance metrics for a company's content and operations. Returns key metrics.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      metric: {
        type: "string",
        enum: ["runs", "drafts", "tool_calls", "costs", "all"],
        description: "Which metric to fetch",
      },
      periodDays: { type: "number", description: "Number of days to look back", default: 30 },
    },
    required: ["companyId", "metric"],
  },
  handler: async (input) => {
    const { companyId, metric, periodDays } = input as {
      companyId: string;
      metric: string;
      periodDays?: number;
    };

    const since = new Date();
    since.setDate(since.getDate() - (periodDays ?? 30));

    const results: Record<string, unknown> = { companyId, period: { since: since.toISOString() } };

    if (metric === "runs" || metric === "all") {
      const runs = await prisma.run.count({
        where: {
          pipeline: { companyId },
          createdAt: { gte: since },
        },
      });
      const completed = await prisma.run.count({
        where: {
          pipeline: { companyId },
          status: "COMPLETED",
          createdAt: { gte: since },
        },
      });
      results.runs = { total: runs, completed, successRate: runs > 0 ? completed / runs : 0 };
    }

    if (metric === "drafts" || metric === "all") {
      const drafts = await prisma.draft.count({
        where: { companyId, createdAt: { gte: since } },
      });
      const published = await prisma.draft.count({
        where: { companyId, status: "PUBLISHED", createdAt: { gte: since } },
      });
      results.drafts = { total: drafts, published };
    }

    if (metric === "tool_calls" || metric === "all") {
      const toolCalls = await prisma.toolCall.count({
        where: {
          runStep: { run: { pipeline: { companyId } } },
          createdAt: { gte: since },
        },
      });
      results.toolCalls = { total: toolCalls };
    }

    return results;
  },
});

registerTool({
  name: "generate_report",
  description: "Generate a summary report of company performance and key insights.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      reportType: {
        type: "string",
        enum: ["daily", "weekly", "monthly"],
        description: "Report period type",
      },
    },
    required: ["companyId", "reportType"],
  },
  // BRA-225: the handler scopes its own reads by the acting tenant (injected by the executors after companyId validation).
  meta: { requiresApproval: false, riskLevel: "low", injectTenantId: true },
  handler: async (input) => {
    const { companyId, reportType, tenantId } = input as { companyId: string; reportType: string; tenantId?: unknown };
    if (typeof tenantId !== "string" || !tenantId) throw new Error("Tenant scope required for generate_report");

    const daysMap: Record<string, number> = { daily: 1, weekly: 7, monthly: 30 };
    const days = daysMap[reportType] ?? 7;
    const since = new Date();
    since.setDate(since.getDate() - days);

    const [runCount, draftCount, stepCount] = await Promise.all([
      prisma.run.count({ where: { pipeline: { companyId, company: { tenantId } }, createdAt: { gte: since } } }),
      prisma.draft.count({ where: { companyId, company: { tenantId }, createdAt: { gte: since } } }),
      prisma.runStep.count({
        where: { run: { pipeline: { companyId, company: { tenantId } } }, createdAt: { gte: since } },
      }),
    ]);

    return {
      companyId,
      reportType,
      period: { from: since.toISOString(), to: new Date().toISOString() },
      summary: { runs: runCount, drafts: draftCount, steps: stepCount },
      note: "Agent should interpret these numbers and provide insights in response.",
    };
  },
});

registerTool({
  name: "compare_performance",
  description: "Compare performance between two time periods for a company.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      currentDays: { type: "number", description: "Current period (days)", default: 7 },
      previousDays: { type: "number", description: "Previous period (days)", default: 7 },
    },
    required: ["companyId"],
  },
  // BRA-225: same as generate_report: the reads carry the acting tenant.
  meta: { requiresApproval: false, riskLevel: "low", injectTenantId: true },
  handler: async (input) => {
    const { companyId, currentDays, previousDays, tenantId } = input as {
      companyId: string;
      currentDays?: number;
      previousDays?: number;
      tenantId?: unknown;
    };
    if (typeof tenantId !== "string" || !tenantId) throw new Error("Tenant scope required for compare_performance");

    const now = new Date();
    const currentStart = new Date(now);
    currentStart.setDate(currentStart.getDate() - (currentDays ?? 7));
    const previousStart = new Date(currentStart);
    previousStart.setDate(previousStart.getDate() - (previousDays ?? 7));

    const [currentRuns, previousRuns] = await Promise.all([
      prisma.run.count({
        where: { pipeline: { companyId, company: { tenantId } }, createdAt: { gte: currentStart } },
      }),
      prisma.run.count({
        where: {
          pipeline: { companyId, company: { tenantId } },
          createdAt: { gte: previousStart, lt: currentStart },
        },
      }),
    ]);

    const change = previousRuns > 0
      ? ((currentRuns - previousRuns) / previousRuns) * 100
      : currentRuns > 0 ? 100 : 0;

    return {
      companyId,
      current: { runs: currentRuns, period: `last ${currentDays ?? 7} days` },
      previous: { runs: previousRuns, period: `previous ${previousDays ?? 7} days` },
      changePercent: Math.round(change * 100) / 100,
    };
  },
});

// ─── MEMORY TOOLS ────────────────────────────────────────

const StoreMemoryInput = z.object({
  companyId: z.string().min(1).max(200),
  type: z.enum(["EPISODIC", "SEMANTIC", "PROCEDURAL"]),
  content: z.string().min(1).max(10_000),
  confidence: z.number().min(0).max(1).optional(),
  source: z.string().max(200).optional(),
});

registerZodTool({
  name: "store_memory",
  description:
    "Store a new memory item (episodic, semantic, or procedural). Memories start as CANDIDATE status.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      type: { type: "string", enum: ["EPISODIC", "SEMANTIC", "PROCEDURAL"] },
      content: { type: "string", description: "Memory content to store" },
      confidence: { type: "number", description: "Confidence score 0-1", default: 0.5 },
      source: { type: "string", description: "Source of this memory (e.g. run ID)" },
    },
    required: ["companyId", "type", "content"],
  },
  zodSchema: StoreMemoryInput,
  handler: async ({ companyId, type, content, confidence, source }) => {

    // Resolve companyId — agent may pass name/slug instead of actual ID
    let resolvedCompanyId = companyId;
    const companyById = await prisma.company.findUnique({ where: { id: companyId } });
    if (!companyById) {
      const companyByName = await prisma.company.findFirst({
        where: { OR: [{ name: companyId }, { slug: companyId }] },
      });
      if (companyByName) {
        resolvedCompanyId = companyByName.id;
      } else {
        return { error: `Company not found: ${companyId}`, status: "FAILED" };
      }
    }

    // CRITICAL: Memory starts as CANDIDATE — never directly APPROVED
    const memory = await prisma.memoryItem.create({
      data: {
        companyId: resolvedCompanyId,
        type: type as any,
        status: "CANDIDATE",
        content,
        confidence: confidence ?? 0.5,
        source,
      },
    });

    logger.info({ memoryId: memory.id, type }, "Memory stored as candidate");
    return { memoryId: memory.id, type, status: "CANDIDATE" };
  },
});

const RecallMemoryInput = z.object({
  companyId: z.string().min(1).max(200),
  query: z.string().min(1).max(2_000),
  type: z.enum(["EPISODIC", "SEMANTIC", "PROCEDURAL"]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

registerZodTool({
  name: "recall_memory",
  description:
    "Search and recall relevant memories for a given query. Returns matching memory items.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      query: { type: "string", description: "Search query" },
      type: { type: "string", enum: ["EPISODIC", "SEMANTIC", "PROCEDURAL"] },
      limit: { type: "number", description: "Max results", default: 5 },
    },
    required: ["companyId", "query"],
  },
  zodSchema: RecallMemoryInput,
  handler: async ({ companyId, query, type, limit }) => {

    // Text-based search until pgvector semantic search is implemented (Faz 2)
    const memories = await prisma.memoryItem.findMany({
      where: {
        companyId,
        status: { in: ["CANDIDATE", "APPROVED"] },
        ...(type && { type: type as any }),
        content: { contains: query, mode: "insensitive" },
      },
      orderBy: [{ status: "desc" }, { confidence: "desc" }],
      take: limit ?? 5,
    });

    // Update use counts
    if (memories.length > 0) {
      await prisma.memoryItem.updateMany({
        where: { id: { in: memories.map((m) => m.id) } },
        data: { useCount: { increment: 1 }, lastUsedAt: new Date() },
      });
    }

    return {
      query,
      results: memories.map((m) => ({
        id: m.id,
        type: m.type,
        status: m.status,
        content: m.content,
        confidence: m.confidence,
        useCount: m.useCount,
      })),
    };
  },
});

registerTool({
  name: "consolidate_memories",
  description:
    "Trigger memory consolidation — promote high-confidence candidates, deprecate stale ones.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
    },
    required: ["companyId"],
  },
  handler: async (input) => {
    const { companyId } = input as { companyId: string };

    // Promote candidates with high confidence and use count
    const promoted = await prisma.memoryItem.updateMany({
      where: {
        companyId,
        status: "CANDIDATE",
        confidence: { gte: 0.8 },
        useCount: { gte: 3 },
      },
      data: { status: "APPROVED", promotedAt: new Date() },
    });

    // Deprecate stale approved memories (not used in 90 days)
    const staleDate = new Date();
    staleDate.setDate(staleDate.getDate() - 90);
    const deprecated = await prisma.memoryItem.updateMany({
      where: {
        companyId,
        status: "APPROVED",
        lastUsedAt: { lt: staleDate },
      },
      data: { status: "DEPRECATED" },
    });

    return {
      companyId,
      promoted: promoted.count,
      deprecated: deprecated.count,
    };
  },
});

// ─── HERO ONBOARDING PIPELINE TOOLS ─────────────────────

registerTool({
  name: "generate_brand_voice",
  description: "Analyze input and generate a brand voice profile for the company.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      niche: { type: "string", description: "Company niche/industry" },
      targetAudience: { type: "string", description: "Target audience description" },
      references: { type: "array", items: { type: "string" }, description: "Reference brands or tone examples" },
    },
    required: ["companyId", "niche"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, niche, targetAudience, references } = input as any;
    // The brand voice will be generated by Claude in the agent loop
    // and stored as a memory item
    const memory = await prisma.memoryItem.create({
      data: {
        companyId,
        type: "SEMANTIC",
        status: "CANDIDATE",
        content: `Brand voice profile for ${niche} company targeting ${targetAudience ?? "general audience"}. References: ${(references ?? []).join(", ") || "none"}.`,
        confidence: 0.7,
        source: "onboarding",
      },
    });
    return { memoryId: memory.id, type: "brand_voice", status: "generated" };
  },
});

registerTool({
  name: "generate_icp",
  description: "Generate an Ideal Customer Profile (ICP) for the company.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      niche: { type: "string", description: "Company niche" },
      targetAudience: { type: "string", description: "Target audience" },
      channels: { type: "array", items: { type: "string" }, description: "Active channels" },
    },
    required: ["companyId", "niche"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, niche, targetAudience, channels } = input as any;
    const memory = await prisma.memoryItem.create({
      data: {
        companyId,
        type: "SEMANTIC",
        status: "CANDIDATE",
        content: `ICP for ${niche}: target audience is ${targetAudience ?? "businesses"}. Active on ${(channels ?? []).join(", ") || "social media"}.`,
        confidence: 0.7,
        source: "onboarding",
      },
    });
    return { memoryId: memory.id, type: "icp", status: "generated" };
  },
});

registerTool({
  name: "generate_content_strategy",
  description: "Generate a 7-day content strategy with posting schedule.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      days: { type: "number", description: "Number of days to plan", default: 7 },
      platforms: { type: "array", items: { type: "string" }, description: "Target platforms" },
      postsPerDay: { type: "number", description: "Posts per day per platform", default: 1 },
    },
    required: ["companyId"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, days, platforms, postsPerDay } = input as any;
    // Agent will generate the actual strategy content
    return {
      status: "strategy_ready",
      companyId,
      days: days ?? 7,
      platforms: platforms ?? ["tiktok", "linkedin"],
      postsPerDay: postsPerDay ?? 1,
      note: "Agent should produce a day-by-day content calendar in its response.",
    };
  },
});

registerTool({
  name: "generate_outreach_pitch",
  description: "Generate a collaboration/outreach pitch draft for partnerships.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      pitchType: { type: "string", enum: ["collaboration", "sponsorship", "partnership"], description: "Type of pitch" },
      targetDescription: { type: "string", description: "Who is the pitch for" },
    },
    required: ["companyId", "pitchType"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, pitchType, targetDescription } = input as any;
    const draft = await prisma.draft.create({
      data: {
        companyId,
        type: "EMAIL",
        title: `${pitchType} pitch`,
        content: { pitchType, targetDescription: targetDescription ?? "", body: "" },
        channel: "email",
        status: "PENDING",
      },
    });
    return { draftId: draft.id, type: pitchType, status: "draft_created" };
  },
});

// ─── CRM TOOLS ──────────────────────────────────────────

const CrmCreateContactInput = z.object({
  companyId: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  email: z.string().email().max(320),
  source: z.string().max(100).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
});

registerZodTool({
  name: "crm_create_contact",
  description: "Create a new contact in the CRM (HubSpot + internal DB).",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      name: { type: "string", description: "Contact full name" },
      email: { type: "string", description: "Contact email" },
      source: { type: "string", description: "Lead source (landing_form, linkedin, email)" },
      properties: { type: "object", description: "Additional properties" },
    },
    required: ["companyId", "name", "email"],
  },
  meta: { requiresApproval: false, riskLevel: "low", rateLimit: 30 },
  zodSchema: CrmCreateContactInput,
  handler: async ({ companyId, name, email, source, properties }) => {
    const contact = await prisma.contact.create({
      data: { companyId, name, email, properties: { source: source ?? "agent", ...(properties ?? {}) } as any },
    });
    return { contactId: contact.id, name, email };
  },
});

const CrmCreateDealInput = z.object({
  companyId: z.string().min(1).max(200),
  contactId: z.string().min(1).max(200),
  title: z.string().min(1).max(500),
  valueUsd: z.number().min(0).max(10_000_000).optional(),
  stage: z
    .enum(["LEAD", "QUALIFIED", "PROPOSAL_SENT", "NEGOTIATION", "CLOSED_WON", "CLOSED_LOST"])
    .optional(),
});

registerZodTool({
  name: "crm_create_deal",
  description: "Create a new deal in the sales pipeline.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      contactId: { type: "string", description: "Contact ID" },
      title: { type: "string", description: "Deal title" },
      valueUsd: { type: "number", description: "Deal value in USD" },
      stage: { type: "string", enum: ["LEAD", "QUALIFIED", "PROPOSAL_SENT", "NEGOTIATION", "CLOSED_WON", "CLOSED_LOST"] },
    },
    required: ["companyId", "contactId", "title"],
  },
  meta: { requiresApproval: false, riskLevel: "medium" },
  zodSchema: CrmCreateDealInput,
  handler: async ({ companyId, contactId, title, valueUsd, stage }) => {
    const deal = await prisma.deal.create({
      data: {
        companyId,
        contactId,
        title,
        amountUsd: valueUsd ?? 0,
        stage: stage ?? "LEAD",
        properties: {},
      },
    });
    return { dealId: deal.id, title, stage: deal.stage };
  },
});

registerTool({
  name: "crm_update_deal_stage",
  description: "Update a deal's pipeline stage.",
  inputSchema: {
    type: "object" as const,
    properties: {
      dealId: { type: "string", description: "Deal ID" },
      stage: { type: "string", enum: ["LEAD", "QUALIFIED", "PROPOSAL_SENT", "NEGOTIATION", "CLOSED_WON", "CLOSED_LOST"] },
      reason: { type: "string", description: "Why this stage change" },
    },
    required: ["dealId", "stage", "reason"],
  },
  meta: { requiresApproval: false, riskLevel: "low", injectTenantId: true },
  handler: async (input) => {
    const { dealId, stage, reason, tenantId } = input as any;
    if (typeof tenantId !== "string" || !tenantId) throw new Error("Tenant scope required for crm_update_deal_stage");
    if (typeof dealId !== "string" || !dealId) throw new Error("dealId must be a string");
    // SEC-BRA-06c: tenant filter is part of the WRITE (no check-then-update gap).
    const res = await prisma.deal.updateMany({ where: { id: dealId, company: { tenantId } }, data: { stage } });
    if (res.count === 0) throw new Error("Deal not found for this tenant");
    logger.info({ dealId, stage, reason }, "Deal stage updated");
    return { dealId, stage, reason };
  },
});

registerTool({
  name: "crm_search_contacts",
  description: "Search contacts by name, email, or tags.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      query: { type: "string", description: "Search term (name, email, tag)" },
      status: { type: "string", enum: ["LEAD", "MQL", "SQL", "CUSTOMER", "CHURNED"] },
      limit: { type: "number", description: "Max results", default: 20 },
    },
    required: ["companyId", "query"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, query, status, limit } = input as any;
    const contacts = await prisma.contact.findMany({
      where: {
        companyId,
        OR: [
          { name: { contains: query, mode: "insensitive" } },
          { email: { contains: query, mode: "insensitive" } },
          { tags: { has: query } },
        ],
      },
      include: { deals: true },
      take: limit ?? 20,
      orderBy: { createdAt: "desc" },
    });
    return { query, count: contacts.length, contacts: contacts.map((c: any) => ({ id: c.id, name: c.name, email: c.email, dealCount: c.deals?.length ?? 0 })) };
  },
});

registerTool({
  name: "crm_update_contact",
  description: "Update an existing contact's properties.",
  inputSchema: {
    type: "object" as const,
    properties: {
      contactId: { type: "string", description: "Contact ID" },
      name: { type: "string" },
      status: { type: "string", enum: ["LEAD", "MQL", "SQL", "CUSTOMER", "CHURNED"] },
      tags: { type: "array", items: { type: "string" } },
      properties: { type: "object", description: "Additional properties" },
    },
    required: ["contactId"],
  },
  meta: { requiresApproval: false, riskLevel: "low", injectTenantId: true },
  handler: async (input) => {
    // SEC-BRA-06c: allowlist — never mass-assign ownership fields
    // (companyId/tenantId/id/...) from model-controlled input.
    const raw = input as Record<string, unknown>;
    const { contactId, tenantId } = raw;
    if (typeof tenantId !== "string" || !tenantId) throw new Error("Tenant scope required for crm_update_contact");
    if (typeof contactId !== "string" || !contactId) throw new Error("contactId must be a string");
    const updates: Record<string, unknown> = {};
    for (const key of ["name", "status", "tags", "properties"]) {
      if (raw[key] !== undefined) updates[key] = raw[key];
    }
    const res = await prisma.contact.updateMany({
      where: { id: contactId, company: { tenantId } },
      data: updates as any,
    });
    if (res.count === 0) throw new Error("Contact not found for this tenant");
    return { contactId, updated: updates.name !== undefined ? { name: updates.name } : {} };
  },
});

// ─── SOCIAL MEDIA TOOLS ─────────────────────────────────

registerTool({
  name: "social_create_post",
  description: "Create and optionally schedule a social media post. Saves as draft for review.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      platform: { type: "string", enum: ["tiktok", "linkedin", "twitter", "instagram"] },
      content: { type: "string", description: "Post content text" },
      hashtags: { type: "array", items: { type: "string" } },
      scheduledAt: { type: "string", description: "ISO 8601 datetime for scheduling" },
      mediaUrl: { type: "string", description: "Optional media attachment URL" },
    },
    required: ["companyId", "platform", "content"],
  },
  meta: { requiresApproval: false, riskLevel: "medium", rateLimit: 10 },
  handler: async (input) => {
    const { companyId, platform, content, hashtags, scheduledAt, mediaUrl } = input as any;
    const draft = await prisma.draft.create({
      data: {
        companyId,
        type: "SOCIAL_POST",
        title: `${platform} post`,
        content: { body: content, hashtags: hashtags ?? [], mediaUrl },
        channel: platform,
        status: "PENDING",
        ...(scheduledAt && { scheduledAt: new Date(scheduledAt) }),
      },
    });
    return { draftId: draft.id, platform, status: "PENDING", scheduledAt: scheduledAt ?? null };
  },
});

registerTool({
  name: "social_get_analytics",
  description: "Get analytics/metrics for social media content performance.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      platform: { type: "string", enum: ["tiktok", "linkedin", "twitter", "instagram", "all"] },
      periodDays: { type: "number", description: "Days to look back", default: 30 },
    },
    required: ["companyId"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, platform, periodDays } = input as any;
    const since = new Date();
    since.setDate(since.getDate() - (periodDays ?? 30));

    const where: any = { companyId, type: "SOCIAL_POST", createdAt: { gte: since } };
    if (platform && platform !== "all") where.channel = platform;

    const [total, published, pending] = await Promise.all([
      prisma.draft.count({ where }),
      prisma.draft.count({ where: { ...where, status: "PUBLISHED" } }),
      prisma.draft.count({ where: { ...where, status: "PENDING" } }),
    ]);

    return {
      companyId,
      platform: platform ?? "all",
      period: `last ${periodDays ?? 30} days`,
      posts: { total, published, pending },
      note: "Platform-specific engagement metrics require API integration.",
    };
  },
});

// ─── CONTENT GENERATION TOOLS ───────────────────────────

registerTool({
  name: "content_generate",
  description: "Generate content (blog, ad copy, video script) for a given topic and format.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      type: { type: "string", enum: ["BLOG_POST", "AD_COPY", "VIDEO_SCRIPT", "EMAIL"] },
      topic: { type: "string", description: "Topic or brief" },
      tone: { type: "string", enum: ["professional", "casual", "humorous", "inspirational"] },
      language: { type: "string", default: "en" },
      maxLength: { type: "number", description: "Approximate max word count" },
    },
    required: ["companyId", "type", "topic"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, type, topic, tone, language, maxLength } = input as any;
    // Agent will generate the actual content. This tool signals intent and saves a placeholder draft.
    const draft = await prisma.draft.create({
      data: {
        companyId,
        type,
        title: topic,
        content: { topic, tone: tone ?? "professional", language: language ?? "en", maxLength, body: "" },
        status: "PENDING",
      },
    });
    return { draftId: draft.id, type, topic, status: "draft_created", note: "Agent should fill the body content in its response." };
  },
});

registerTool({
  name: "content_generate_image_prompt",
  description: "Generate an image generation prompt for DALL-E, Midjourney, or similar tools.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      description: { type: "string", description: "What the image should depict" },
      style: { type: "string", enum: ["photorealistic", "illustration", "3d", "minimal", "abstract"] },
      aspectRatio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3"] },
    },
    required: ["companyId", "description"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { description, style, aspectRatio } = input as any;
    return {
      prompt: `${style ?? "photorealistic"} style, ${description}, aspect ratio ${aspectRatio ?? "1:1"}, high quality, professional`,
      style: style ?? "photorealistic",
      aspectRatio: aspectRatio ?? "1:1",
      note: "Use this prompt with an image generation API.",
    };
  },
});

registerTool({
  name: "proposal_generate",
  description: "Generate a business proposal draft for a deal or partnership.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      dealId: { type: "string", description: "Associated deal ID" },
      recipientName: { type: "string", description: "Recipient name/company" },
      serviceDescription: { type: "string", description: "What service is being proposed" },
      pricingTier: { type: "string", description: "Pricing information" },
    },
    required: ["companyId", "recipientName", "serviceDescription"],
  },
  meta: { requiresApproval: false, riskLevel: "medium" },
  handler: async (input) => {
    const { companyId, dealId, recipientName, serviceDescription, pricingTier } = input as any;
    const draft = await prisma.draft.create({
      data: {
        companyId,
        type: "EMAIL",
        title: `Proposal for ${recipientName}`,
        content: { recipientName, serviceDescription, pricingTier, dealId, body: "" },
        channel: "email",
        status: "PENDING",
      },
    });
    return { draftId: draft.id, recipientName, status: "draft_created" };
  },
});

// ─── SEARCH TOOLS ───────────────────────────────────────

registerTool({
  name: "web_search",
  description: "Search the web for information relevant to a task. Returns summarized results.",
  inputSchema: {
    type: "object" as const,
    properties: {
      query: { type: "string", description: "Search query" },
      maxResults: { type: "number", description: "Max results to return", default: 5 },
    },
    required: ["query"],
  },
  meta: { requiresApproval: false, riskLevel: "low", rateLimit: 10 },
  handler: async (input) => {
    const { query, maxResults } = input as any;
    // In production, integrate with a search API (Serper, Brave, etc.)
    return {
      query,
      results: [],
      note: "Web search requires API integration (Serper/Brave). Agent should use its knowledge for now.",
    };
  },
});

registerTool({
  name: "knowledge_base_search",
  description: "Search the company's knowledge base and memory for relevant information.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      query: { type: "string", description: "Search query" },
      types: { type: "array", items: { type: "string", enum: ["EPISODIC", "SEMANTIC", "PROCEDURAL"] } },
      limit: { type: "number", default: 10 },
    },
    required: ["companyId", "query"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, query, types, limit } = input as any;
    const where: any = {
      companyId,
      status: { in: ["CANDIDATE", "APPROVED"] },
      content: { contains: query, mode: "insensitive" },
    };
    if (types?.length) where.type = { in: types };

    const memories = await prisma.memoryItem.findMany({
      where,
      orderBy: [{ status: "desc" }, { confidence: "desc" }],
      take: limit ?? 10,
    });

    // Also search drafts
    const drafts = await prisma.draft.findMany({
      where: {
        companyId,
        title: { contains: query, mode: "insensitive" },
      },
      take: 5,
      orderBy: { createdAt: "desc" },
    });

    return {
      query,
      memories: memories.map((m: any) => ({ id: m.id, type: m.type, content: m.content, confidence: m.confidence })),
      drafts: drafts.map((d: any) => ({ id: d.id, type: d.type, title: d.title })),
    };
  },
});

// ─── EMAIL TOOLS ────────────────────────────────────────

registerTool({
  name: "email_send",
  description: "Send an email to a contact. Creates a draft by default for review.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      to: { type: "string", description: "Recipient email" },
      subject: { type: "string", description: "Email subject" },
      body: { type: "string", description: "Email body (HTML)" },
      mode: { type: "string", enum: ["draft", "send"], description: "Send immediately or save as draft" },
    },
    required: ["companyId", "to", "subject", "body"],
  },
  meta: { requiresApproval: false, riskLevel: "medium", rateLimit: 10 },
  handler: async (input) => {
    const { companyId, to, subject, body } = input as any;
    // Draft only: this tool never contacts a provider; `mode` is accepted for compatibility.
    const draft = await prisma.draft.create({
      data: {
        companyId,
        type: "EMAIL",
        title: subject,
        content: { to, subject, body },
        channel: "email",
        // BRA-217: always PENDING. Sending is a human approval on the draft (the approve route claims PENDING).
        status: "PENDING",
      },
    });
    return { draftId: draft.id, status: draft.status, to, subject };
  },
});

registerTool({
  name: "email_send_sequence",
  description: "Enroll a contact in an outreach sequence.",
  inputSchema: {
    type: "object" as const,
    properties: {
      sequenceId: { type: "string", description: "Outreach sequence ID" },
      contactId: { type: "string", description: "Contact ID" },
    },
    required: ["sequenceId", "contactId"],
  },
  meta: { requiresApproval: false, riskLevel: "medium", rateLimit: 5 },
  handler: async (input) => {
    const { sequenceId, contactId } = input as any;
    const { assertOutboundFeatureEnabled } = await import("../../lib/outbound-gates");
    assertOutboundFeatureEnabled("outreach");
    assertOutboundFeatureEnabled("email");
    const enrollment = await prisma.outreachEnrollment.create({
      data: { sequenceId, contactId, currentStep: 0, status: "ACTIVE" },
    });
    return { enrollmentId: enrollment.id, status: "ACTIVE" };
  },
});

// ─── SPEND TOOLS (require approval) ────────────────────

registerTool({
  name: "ad_spend",
  description: "Allocate budget for paid advertising. Requires human approval.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID" },
      platform: { type: "string", enum: ["google_ads", "meta_ads", "linkedin_ads", "tiktok_ads"] },
      budgetUsd: { type: "number", description: "Budget in USD" },
      campaign: { type: "string", description: "Campaign description" },
    },
    required: ["companyId", "platform", "budgetUsd", "campaign"],
  },
  meta: { requiresApproval: true, riskLevel: "high", moneyTouching: true },
  handler: async (input) => {
    // This will be caught by the approval gate in tool-executor
    return { status: "approved_and_executed", ...(input as object) };
  },
});

// ─── AI Generation Tools (require external integrations) ───

registerTool({
  name: "generate_image",
  description: "Generate an image using AI (DALL-E / Midjourney / Flux). Requires OPENAI integration. Returns image URL or indicates missing integration.",
  inputSchema: {
    type: "object" as const,
    properties: {
      prompt: { type: "string", description: "Image generation prompt" },
      style: { type: "string", description: "Style hint: realistic, cartoon, abstract, etc." },
      size: { type: "string", enum: ["1024x1024", "1792x1024", "1024x1792"], description: "Image dimensions" },
      companyId: { type: "string", description: "Company ID for integration lookup" },
    },
    required: ["prompt", "companyId"],
  },
  // PR-4b: estimateCostUsd + moneyTouching + paidBy. paidExternalCall stays (the plan tier, the ungoverned paths and the B3 refusal read it).
  // description and inputSchema are unchanged (the model sees the same tool as before).
  meta: { requiresApproval: false, riskLevel: "medium", paidExternalCall: true, moneyTouching: true, paidBy: "tenant", estimateCostUsd: estimateImageUsd },
  handler: async (input) => {
    const { companyId } = input as { companyId: string };
    // the SAME normaliser the estimate prices: what is sent is what was priced (an unknown / missing size is sent as the default)
    const n = normalizeImageInput(input);
    const { getActiveIntegration } = await import("../integration/checker");
    const creds = await getActiveIntegration(companyId, "OPENAI");
    if (!creds) {
      return {
        status: "MISSING_INTEGRATION",
        provider: "OPENAI",
        message: "OpenAI integration not configured. Please add your OpenAI API key in Settings > Integrations.",
        draft: { prompt: n.prompt, style: n.style, size: n.size ?? undefined, note: "Image will be generated once OpenAI is connected" },
      };
    }
    // Real OpenAI DALL-E call (PR-4b: timeout; HTTP refusal = FAILED, timeout / dropped connection / unreadable answer = UNKNOWN; no provider text returned)
    const call = await callProvider("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.apiKey}` },
      body: JSON.stringify({
        model: "dall-e-3",
        prompt: n.style ? `${n.prompt}. Style: ${n.style}` : n.prompt,
        size: n.size ?? IMAGE_DEFAULT_SIZE,
        n: 1,
      }),
    }, IMAGE_TIMEOUT_MS);
    if (!call.ok) return call.failure;
    const body = await readProviderJson(call.response);
    if (!body.ok) return body.failure;
    const first = (body.data.data as Array<{ url?: unknown; revised_prompt?: unknown }> | undefined)?.[0];
    return { status: "COMPLETED", imageUrl: first?.url, revisedPrompt: first?.revised_prompt };
  },
});

registerTool({
  name: "generate_video",
  description: "Generate a video using AI (Runway / Pika). Requires RUNWAY integration. Returns video URL or indicates missing integration.",
  inputSchema: {
    type: "object" as const,
    properties: {
      prompt: { type: "string", description: "Video generation prompt" },
      duration: { type: "number", description: "Duration in seconds (4-16)" },
      imageUrl: { type: "string", description: "Optional: source image URL for image-to-video" },
      companyId: { type: "string", description: "Company ID for integration lookup" },
    },
    required: ["prompt", "companyId"],
  },
  meta: { requiresApproval: false, riskLevel: "medium", paidExternalCall: true, moneyTouching: true, paidBy: "tenant", estimateCostUsd: estimateVideoUsd },
  handler: async (input) => {
    const { companyId } = input as { companyId: string };
    // the SAME normaliser the estimate prices: the duration is clamped to 4-16 s (fractions round up; none = 5) before it is sent
    const n = normalizeVideoInput(input);
    const { getActiveIntegration } = await import("../integration/checker");
    const creds = await getActiveIntegration(companyId, "RUNWAY");
    if (!creds) {
      return {
        status: "MISSING_INTEGRATION",
        provider: "RUNWAY",
        message: "Runway ML integration not configured. Please add your Runway API key in Settings > Integrations.",
        draft: { prompt: n.prompt, duration: n.durationSec, imageUrl: n.imageUrl, note: "Video will be generated once Runway is connected" },
      };
    }
    const call = await callProvider("https://api.dev.runwayml.com/v1/image_to_video", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.apiKey}`, "X-Runway-Version": "2024-11-06" },
      body: JSON.stringify({
        model: "gen3a_turbo",
        promptText: n.prompt,
        duration: n.durationSec,
        ...(n.imageUrl ? { promptImage: n.imageUrl } : {}),
      }),
    }, VIDEO_TIMEOUT_MS);
    if (!call.ok) return call.failure;
    const body = await readProviderJson(call.response);
    if (!body.ok) return body.failure;
    return { status: "COMPLETED", taskId: body.data.id, message: "Video generation started. Poll for completion." };
  },
});

registerTool({
  name: "text_to_speech",
  description: "Generate voice audio from text using ElevenLabs. Requires ELEVENLABS integration.",
  inputSchema: {
    type: "object" as const,
    properties: {
      text: { type: "string", description: "Text to convert to speech" },
      voiceId: { type: "string", description: "ElevenLabs voice ID (optional, uses default)" },
      companyId: { type: "string", description: "Company ID for integration lookup" },
    },
    required: ["text", "companyId"],
  },
  meta: { requiresApproval: false, riskLevel: "low", paidExternalCall: true, moneyTouching: true, paidBy: "tenant", estimateCostUsd: estimateSpeechUsd },
  handler: async (input) => {
    const { companyId } = input as { companyId: string };
    // the SAME normaliser the estimate prices: text up to 5000 characters, a plain voice id (it goes into the request path)
    const n = normalizeSpeechInput(input);
    const { getActiveIntegration } = await import("../integration/checker");
    const creds = await getActiveIntegration(companyId, "ELEVENLABS");
    if (!creds) {
      return {
        status: "MISSING_INTEGRATION",
        provider: "ELEVENLABS",
        message: "ElevenLabs integration not configured. Please add your ElevenLabs API key in Settings > Integrations.",
        draft: { text: n.text, voiceId: n.voiceId, note: "Audio will be generated once ElevenLabs is connected" },
      };
    }
    const call = await callProvider(`https://api.elevenlabs.io/v1/text-to-speech/${n.voiceId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "xi-api-key": creds.apiKey },
      body: JSON.stringify({ text: n.text, model_id: "eleven_monolingual_v1" }),
    }, SPEECH_TIMEOUT_MS);
    if (!call.ok) return call.failure;
    return {
      status: "COMPLETED",
      message: "Audio generated successfully",
      contentType: call.response.headers.get("content-type"),
      size: call.response.headers.get("content-length"),
    };
  },
});

// ─── GitHub read-only tools (E3 T4 — git-awareness) ──
//
// Two READ-ONLY status tools so a taking-over agent can inspect the repo's git
// state during a handoff ("git/PR durumunun otomatik okunması" — plan §2.4).
// Both reuse the tenant's GITHUB Integration credentials (same MISSING_INTEGRATION
// pattern as generate_image); no writes, so requiresApproval:false/riskLevel:low.
// owner defaults to the credentials' defaultOwner when the caller omits it.

registerTool({
  name: "get_github_pr_status",
  description:
    "Read the status of a pull request (state, merged, mergeable, checks-relevant fields, head/base refs, diff size). Read-only. Requires a GITHUB integration.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID for integration lookup" },
      prNumber: { type: "number", description: "Pull request number" },
      owner: { type: "string", description: "Repo owner/org (optional; falls back to the integration's default owner)" },
      repo: { type: "string", description: "Repository name" },
    },
    required: ["companyId", "prNumber", "repo"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, prNumber, owner, repo } = input as {
      companyId: string; prNumber: number; owner?: string; repo: string;
    };
    const { getActiveIntegration } = await import("../integration/checker");
    const creds = await getActiveIntegration(companyId, "GITHUB");
    if (!creds) {
      return {
        status: "MISSING_INTEGRATION",
        provider: "GITHUB",
        message: "GitHub integration not configured. Please add your GitHub Personal Access Token in Settings > Integrations.",
      };
    }
    const resolvedOwner = owner || creds.defaultOwner;
    if (!resolvedOwner) {
      return { status: "FAILED", error: "No owner provided and the GitHub integration has no default owner." };
    }
    try {
      const { getGitHubPRStatus } = await import("@ai-company-os/integrations");
      const pr = await getGitHubPRStatus(
        { personalAccessToken: creds.personalAccessToken, defaultOwner: creds.defaultOwner },
        resolvedOwner,
        repo,
        prNumber,
      );
      return { status: "COMPLETED", pr };
    } catch (err) {
      return { status: "FAILED", error: err instanceof Error ? err.message : String(err) };
    }
  },
});

registerTool({
  name: "get_github_branch_status",
  description:
    "Read a branch's position relative to a base branch (ahead/behind commits, head SHA). Read-only. Requires a GITHUB integration.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID for integration lookup" },
      branch: { type: "string", description: "Branch to inspect" },
      base: { type: "string", description: "Base branch to compare against (default: main)" },
      owner: { type: "string", description: "Repo owner/org (optional; falls back to the integration's default owner)" },
      repo: { type: "string", description: "Repository name" },
    },
    required: ["companyId", "branch", "repo"],
  },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: async (input) => {
    const { companyId, branch, base, owner, repo } = input as {
      companyId: string; branch: string; base?: string; owner?: string; repo: string;
    };
    const { getActiveIntegration } = await import("../integration/checker");
    const creds = await getActiveIntegration(companyId, "GITHUB");
    if (!creds) {
      return {
        status: "MISSING_INTEGRATION",
        provider: "GITHUB",
        message: "GitHub integration not configured. Please add your GitHub Personal Access Token in Settings > Integrations.",
      };
    }
    const resolvedOwner = owner || creds.defaultOwner;
    if (!resolvedOwner) {
      return { status: "FAILED", error: "No owner provided and the GitHub integration has no default owner." };
    }
    try {
      const { getGitHubBranchStatus } = await import("@ai-company-os/integrations");
      const branchStatus = await getGitHubBranchStatus(
        { personalAccessToken: creds.personalAccessToken, defaultOwner: creds.defaultOwner },
        resolvedOwner,
        repo,
        branch,
        base || "main",
      );
      return { status: "COMPLETED", branch: branchStatus };
    } catch (err) {
      return { status: "FAILED", error: err instanceof Error ? err.message : String(err) };
    }
  },
});

// create_pull_request: DRY-RUN ONLY. Gerçek PR açma ayrı bilet + kurucu onayı;
// bu araç dry-run. Ağa çıkmaz, `prUrl:null` döner (receipt'te "pr" kanıtı sayılmaz).
registerTool({
  name: "create_pull_request",
  description:
    "Dry-run of opening a pull request: validates input and returns the request that would be sent. Does NOT create a PR. Requires a GITHUB integration.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company ID for integration lookup" },
      repo: { type: "string", description: "Repository name" },
      title: { type: "string", description: "Pull request title" },
      body: { type: "string", description: "Pull request description" },
      head: { type: "string", description: "Head branch" },
      base: { type: "string", description: "Base branch (default: main)" },
      draft: { type: "boolean", description: "Open as draft" },
      owner: { type: "string", description: "Repo owner/org (optional; falls back to the integration's default owner)" },
    },
    required: ["companyId", "repo", "title", "body", "head"],
  },
  meta: { requiresApproval: true, riskLevel: "high" },
  handler: async (input) => {
    const { companyId, repo, title, body, head, base, draft, owner } = input as {
      companyId: string; repo: string; title: string; body: string; head: string;
      base?: string; draft?: boolean; owner?: string;
    };
    const { getActiveIntegration } = await import("../integration/checker");
    const creds = await getActiveIntegration(companyId, "GITHUB");
    if (!creds) {
      return {
        status: "MISSING_INTEGRATION",
        provider: "GITHUB",
        message: "GitHub integration not configured. Please add your GitHub Personal Access Token in Settings > Integrations.",
      };
    }
    const resolvedOwner = owner || creds.defaultOwner;
    if (!resolvedOwner) {
      return { status: "FAILED", error: "No owner provided and the GitHub integration has no default owner." };
    }
    try {
      const { dryRunGitHubPR } = await import("@ai-company-os/integrations");
      const result = dryRunGitHubPR(resolvedOwner, repo, title, body ?? "", head, base || "main", draft === true);
      return { status: "COMPLETED", dryRun: true, prUrl: null, request: result.request };
    } catch (err) {
      return { status: "FAILED", error: err instanceof Error ? err.message : String(err) };
    }
  },
});

// ─── Voice agent tool — placeOutboundCall(voiceAgentId, prompt) ──
//
// Delegated to from a non-voice agent (e.g. the sales agent saying
// "call this number, qualify them, book a meeting"). Pre-flighted
// through the spend-approval gate because phone calls cost real
// money. The handler resolves the voiceAgentId to a tenant via the
// agent's company, then dispatches through the provider adapter.

registerTool({
  name: "make_outbound_call",
  description:
    "Place an outbound phone call via a configured voice agent. The voice agent will speak with the callee using `prompt` as its instructions.",
  inputSchema: {
    type: "object" as const,
    properties: {
      voiceAgentId: {
        type: "string",
        description: "ID of the VoiceAgent that should make the call (must be in the same company).",
      },
      calleeNumber: {
        type: "string",
        description: "E.164 phone number to dial, e.g. +14155550101.",
      },
      prompt: {
        type: "string",
        description: "Conversational task for the voice agent (e.g. 'Qualify this lead, ask about budget, book a 30-min meeting').",
      },
    },
    required: ["voiceAgentId", "calleeNumber", "prompt"],
  },
  // Paid telephony — money-touching, so gated at every autonomy level (rule #3).
  meta: { requiresApproval: true, riskLevel: "medium", moneyTouching: true },
  handler: async (input) => {
    const { voiceAgentId, calleeNumber, prompt } = input as {
      voiceAgentId: string;
      calleeNumber: string;
      prompt: string;
    };
    const { placeOutboundCall } = await import("../voice/voice.service");
    // tenantId is supplied by the governed-tool runner via the
    // agent context; falling back to looking it up here keeps the
    // ungoverned path (NL builder, onboarding) usable for dry-run
    // tests but the governed path is the production code path.
    const { getActiveTenantContext } = await import("../voice/voice.context-helper");
    const tenantId = (input as any).__tenantId ?? (await getActiveTenantContext(voiceAgentId));
    const result = await placeOutboundCall({
      voiceAgentId,
      tenantId,
      calleeNumber,
      prompt,
    });
    return result;
  },
});

// ─── Web research tool — multi-round autonomous search + distill ──
//
// Returns immediately with a sessionId; the loop runs out-of-band
// and the caller polls /api/v1/research/:id for status. Designed
// for the content + acquisition primitives — when an agent needs
// "give me the 5 best pricing pages in this market" it now has a
// primitive instead of stuffing snippets into the prompt.

registerTool({
  name: "web_research_deep",
  description:
    "Run a multi-round autonomous web research session: search → fetch → distill → synthesise. Returns a session id; poll /research/{id} for results.",
  inputSchema: {
    type: "object" as const,
    properties: {
      companyId: { type: "string", description: "Company that owns the research" },
      query: { type: "string", description: "Research question (5-1000 chars)" },
      maxRounds: { type: "number", description: "Search → distill rounds. 1-6. Default 3." },
      maxSources: { type: "number", description: "Total pages fetched across all rounds. 5-40. Default 20." },
      maxCostUsd: { type: "number", description: "Per-session cost cap in USD. 0.10-10.00. Default 1.00." },
    },
    required: ["companyId", "query"],
  },
  meta: { requiresApproval: false, riskLevel: "low", paidExternalCall: true, moneyTouching: true, paidBy: "platform", estimateCostUsd: estimateResearchUsd },
  handler: async (input) => {
    const { companyId, maxRounds, maxSources } = input as {
      companyId: string;
      maxRounds?: number;
      maxSources?: number;
    };
    // PR-4b: the cap the estimate priced (clamped 0.10-10, none = default) comes from the shared normaliser
    const { query, maxCostUsd } = normalizeResearchInput(input);
    const { startResearch, assertSearchProviderConfigured } = await import("../research/research.service");
    const { clampResearchLimits } = await import("../research/research-limits");
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) {
      return { error: "Company not found" };
    }
    // BRA-213: without a search provider key the session could never run. Throw
    // (the tool call is recorded as FAILED) instead of reporting "PENDING".
    assertSearchProviderConfigured();
    // The model chooses these values: clamp them with the same bounds the HTTP
    // route enforces (a larger value is cut down, never trusted).
    const limits = clampResearchLimits({ maxRounds, maxSources, maxCostUsd });
    const result = await startResearch({
      tenantId: company.tenantId,
      companyId,
      query,
      ...limits,
      // Ties the session to the calling step so a cancelled run stops it.
      initiatedByRunStepId: getToolCallContext()?.runStepId,
    });
    return { sessionId: result.sessionId, status: "PENDING" };
  },
});

// ─── HUMAN-IN-THE-LOOP (the v2 moat) ────────────────────
//
// ask_user lets an agent pause mid-run to ask the operator a question.
// Intercepted by tool-executor (meta.interrupt === "INPUT"): it creates an
// INPUT Approval, drives the run to WAITING_APPROVAL, and pushes a
// notification. The operator's answer (POST /approvals/:id/decide with a
// note) is stored as a SteeringMessage(INPUT) which the agent loop injects
// on resume. The handler below never runs on the governed path — the
// executor short-circuits first; it's only a safe no-op for ungoverned use.
registerTool({
  name: "ask_user",
  description:
    "Pause and ask the human operator a question when you are genuinely blocked — a decision only they can make, missing information, or a clarification you cannot resolve yourself. The run pauses until they answer; their reply is delivered back to you. Use sparingly.",
  inputSchema: {
    type: "object" as const,
    properties: {
      question: { type: "string", description: "The question to ask the human operator." },
    },
    required: ["question"],
  },
  meta: { requiresApproval: false, riskLevel: "low", interrupt: "INPUT" },
  handler: async (input) => {
    return { status: "PENDING_INPUT", ...(input as object) };
  },
});

// ─── EXTERNAL-AUTOMATION CONTROL (the #4 moat — gated) ──
//
// external_control lets an agent act on a CONNECTED automation (n8n / Make /
// Zapier): trigger a run, pause or resume it. Intercepted by tool-executor
// (meta.externalControl): it opens an EXTERNAL_CONTROL Approval carrying the
// intent, drives the run to WAITING_APPROVAL, and pushes — so a human approves
// from the dashboard OR the phone (same approvals queue the app already shows).
// On approve the decide handler runs the real action and feeds the outcome
// back as a SteeringMessage(INPUT) the loop injects on resume. The handler
// below never runs on the governed path; it's a safe no-op otherwise.
registerTool({
  name: "external_control",
  description:
    "Control one of the workspace's CONNECTED external automations (n8n / Make / Zapier): trigger a run, or pause/resume it. The action ALWAYS requires human approval first — the operator approves from the dashboard or their phone, then it runs. List the connection's automations to get the right connectionId and targetId before calling.",
  inputSchema: {
    type: "object" as const,
    properties: {
      connectionId: { type: "string", description: "Id of the connected external automation (from the connections list)." },
      action: { type: "string", enum: ["TRIGGER", "PAUSE", "RESUME"], description: "TRIGGER a run, PAUSE the automation, or RESUME it." },
      targetId: { type: "string", description: "The platform's workflow/scenario id — or, for a generic/Zapier trigger, the full https webhook URL." },
    },
    required: ["connectionId", "action", "targetId"],
  },
  // Intercepted by the executor's externalControl branch before any gate.
  // moneyTouching:true is a fail-safe so it's never ungated if that branch is
  // removed; requiresApproval:true keeps it gated under every autonomy level.
  meta: { requiresApproval: true, riskLevel: "high", moneyTouching: true, externalControl: true },
  handler: async (input) => {
    return { status: "PENDING_APPROVAL", ...(input as object) };
  },
});

logger.info({ toolCount: toolRegistry.size }, "Tool registry initialized");
