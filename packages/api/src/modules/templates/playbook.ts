/**
 * EK1-08 (BRA-445) — save a working job as a reusable playbook.
 *
 * A playbook is a frozen MANUAL pipeline in the same company, captured from ONE
 * run that is provably successful and authorized, carrying that run's limits as
 * its replay cap. See playbook.md for the contract.
 *
 * Capture (capturePlaybook) refuses unless ALL hold, read in one serializable
 * transaction:
 *   - the caller is a member of the run's company and is the run owner or ADMIN+;
 *   - the run is COMPLETED (state, when set, COMPLETED; resultStatus not UNVERIFIED, except as in run/machine-check.ts),
 *     was started by a human (ownerUserId) and its delivery was approved by a human
 *     (BRA-P1-06-N2 deliveryApprovedAt / deliveryApprovedById);
 *   - every run step is COMPLETED (none FAILED, ROLLED_BACK, PENDING or RUNNING) and
 *     there is at least one;
 *   - every approval of the run is APPROVED (none PENDING, REJECTED or EXPIRED);
 *   - the run stayed within its own stored limits (strict check, as at a final step)
 *     and its stored budget parses (a malformed budget is refused, fail closed);
 *   - neither the pipeline nor any agent of the company changed after the run was
 *     created, so the definition and the permissions captured are the ones the run
 *     actually used;
 *   - the company is not ARCHIVED and no playbook was already captured from this run.
 *
 * Inheritance:
 *   - permissions: the playbook pins the company's agent set (ids + updatedAt). Any
 *     added, removed or edited agent (tools, autonomy, model, prompt) makes the replay
 *     refuse; capture again from a fresh approved run;
 *   - cap: the run's job budget (and legacy budgetUsd as maxUsd, the lower wins). When
 *     the run had no step limit, maxSteps is the observed step count. No approval or
 *     spend grant is carried: a replay asks for its own approvals.
 *
 * Replay (playbookReplayBudget, called by POST /pipelines/:id/run before the quota
 * claim): the playbook marker must parse, the definition and agent digests must still
 * match, the trigger must be MANUAL, and the requested budget may only TIGHTEN the
 * cap: a dimension above the cap is refused (409), a missing one is filled from the
 * cap. PATCH and revision restore refuse trigger/schedule/steps edits (assertPlaybookEdit);
 * the runner refuses, at execution start, any playbook run that was not started by hand
 * or whose stored budget is not within the cap (playbookRunRefusal), so a start path that
 * bypasses POST /run (webhook template install, scheduler) still cannot run it.
 */
import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { memberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { ROLE_RANK, type AppRole } from "../../lib/rbac";
import { AppError } from "../../middleware/error";
import { isPermissionQuestion } from "../approval/open-gate";
import { runHasNothingToCheck } from "../run/machine-check";
import { evaluateJobBudget, JobBudgetSchema, parseJobBudget, sumStepTokens, type JobBudget } from "../run/job-budget";

export const PLAYBOOK_VERSION = 1 as const;

/** Flag for the capture route only. Replay enforcement applies to every playbook, flag or not (fail closed). */
export function playbookCaptureEnabled(): boolean {
  return process.env.PLAYBOOK_CAPTURE === "true";
}

const CAP_KEYS = ["maxUsd", "maxTokens", "maxSteps", "timeoutMs", "maxRetries"] as const;
type CapKey = (typeof CAP_KEYS)[number];

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const capSchema = JobBudgetSchema;

const markerSchema = z.object({
  v: z.literal(PLAYBOOK_VERSION),
  sourceRunId: z.string().min(1).max(200),
  sourcePipelineId: z.string().min(1).max(200),
  capturedBy: z.string().min(1).max(200),
  capturedAt: z.string().datetime(),
  definitionDigest: digest,
  agentsDigest: digest,
  cap: capSchema,
  capSource: z.object(Object.fromEntries(CAP_KEYS.map((k) => [k, z.enum(["inherited", "observed"]).optional()])) as
    Record<CapKey, z.ZodOptional<z.ZodEnum<{ inherited: "inherited"; observed: "observed" }>>>).strict(),
}).strict();

export type PlaybookMarker = z.infer<typeof markerSchema>;

/** Stable JSON: object keys sorted at every depth, so jsonb read-back order never changes a digest. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

interface DefinitionFields {
  steps: unknown;
  pipelineType: string;
  managerAgentId: string | null;
  maxDelegationDepth: number;
}

/** What runs: steps and topology. Name, description and enabled are presentation only. */
export function definitionDigest(p: DefinitionFields): string {
  return sha256(canonicalJson({
    steps: p.steps ?? [], pipelineType: p.pipelineType,
    managerAgentId: p.managerAgentId ?? null, maxDelegationDepth: p.maxDelegationDepth,
  }));
}

/** The company's agent set as the runner resolves roles from it. Any add, remove or edit changes it. */
export function agentsDigest(agents: ReadonlyArray<{ id: string; updatedAt: Date }>): string {
  const rows = [...agents].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((a) => [a.id, a.updatedAt.toISOString()]);
  return sha256(canonicalJson(rows));
}

/** The playbook marker on a pipeline config, or null when the pipeline is not a playbook. A present but malformed marker throws. */
export function readPlaybookMarker(config: unknown): PlaybookMarker | null {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  if (!Object.hasOwn(config, "playbook")) return null;
  const parsed = markerSchema.safeParse((config as Record<string, unknown>).playbook);
  if (!parsed.success) throw new AppError(409, "This playbook is damaged and cannot be replayed. Capture it again from an approved run.");
  return parsed.data;
}

const isAdminPlus = (role: string | undefined): boolean =>
  typeof role === "string" && Object.hasOwn(ROLE_RANK, role) &&
  ROLE_RANK[role as AppRole] >= ROLE_RANK.ADMIN;

function decimalToNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(typeof v === "object" ? String(v) : v);
  return Number.isFinite(n) ? n : null;
}

/** The cap a playbook inherits from its source run. Pure. */
export function inheritCap(args: {
  jobBudget: JobBudget | null;
  budgetUsd: number | null;
  observedSteps: number;
  /** Settled cost of the source run. Becomes maxUsd when the run had no USD limit and spent something. */
  observedUsd?: number;
}): { cap: JobBudget; capSource: Partial<Record<CapKey, "inherited" | "observed">> } {
  const cap: Record<string, number> = {};
  const capSource: Partial<Record<CapKey, "inherited" | "observed">> = {};
  for (const key of CAP_KEYS) {
    const v = args.jobBudget?.[key];
    if (v !== undefined) { cap[key] = v; capSource[key] = "inherited"; }
  }
  // budgetUsd 0 means "no budget" to the governance engine, so it is not a cap here either.
  if (args.budgetUsd !== null && args.budgetUsd > 0 && (cap.maxUsd === undefined || args.budgetUsd < cap.maxUsd)) {
    cap.maxUsd = args.budgetUsd;
    capSource.maxUsd = "inherited";
  }
  if (cap.maxSteps === undefined) { cap.maxSteps = args.observedSteps; capSource.maxSteps = "observed"; }
  // No USD limit on the source: a replay may not spend more than the authorized run did. A run that spent nothing
  // keeps no USD cap (a 0 limit stops before the first step); it ran on local or free models with pinned agents.
  if (cap.maxUsd === undefined && args.observedUsd !== undefined && args.observedUsd > 0) {
    cap.maxUsd = args.observedUsd; capSource.maxUsd = "observed";
  }
  const parsed = JobBudgetSchema.parse({ ...cap, ...(args.jobBudget?.warnRatio !== undefined ? { warnRatio: args.jobBudget.warnRatio } : {}) });
  return { cap: parsed, capSource };
}

/**
 * Effective budget for one replay. Pure. The request may only tighten the cap.
 * `requested` is the already-parsed POST body budget (null = none sent).
 */
export function replayBudget(cap: JobBudget, requested: JobBudget | null): JobBudget {
  const out: Record<string, number> = {};
  for (const key of CAP_KEYS) {
    const limit = cap[key];
    const asked = requested?.[key];
    if (limit === undefined) {
      if (asked !== undefined) out[key] = asked;
      continue;
    }
    if (asked !== undefined && asked > limit) {
      throw new AppError(409, `The requested ${key} (${asked}) is above this playbook's replay limit (${limit}).`);
    }
    out[key] = asked ?? limit;
  }
  // A parsed request always carries warnRatio (default 0.8): keep the earlier warning of the two.
  return JobBudgetSchema.parse({ ...out, warnRatio: Math.min(requested?.warnRatio ?? cap.warnRatio, cap.warnRatio) });
}

/**
 * Replay gate for POST /pipelines/:id/run. Returns the budget to store on the run:
 * the request unchanged for an ordinary pipeline, the capped budget for a playbook.
 * Throws 409 when the playbook can no longer be replayed as captured.
 */
export async function playbookReplayBudget(
  pipeline: DefinitionFields & { id: string; companyId: string; trigger: string; config: unknown },
  requested: JobBudget | null,
  tenantId: string,
): Promise<JobBudget | null> {
  const marker = readPlaybookMarker(pipeline.config);
  if (!marker) return requested;
  if (pipeline.trigger !== "MANUAL") throw new AppError(409, "A playbook runs only when started by hand.");
  if (definitionDigest(pipeline) !== marker.definitionDigest) {
    throw new AppError(409, "This playbook's steps changed after it was captured. Capture it again from an approved run.");
  }
  const agents = await prisma.agent.findMany({ where: { companyId: pipeline.companyId, company: { tenantId } }, select: { id: true, updatedAt: true } });
  if (agentsDigest(agents) !== marker.agentsDigest) {
    throw new AppError(409, "The workspace's agents or their permissions changed after this playbook was captured. Capture it again from an approved run.");
  }
  return replayBudget(marker.cap, requested);
}

/** PATCH / revision-restore freeze: a playbook's trigger, schedule and steps cannot be edited. */
export function assertPlaybookEdit(config: unknown, patch: { trigger?: unknown; schedule?: unknown; steps?: unknown }): void {
  // A damaged marker still marks a playbook: stay frozen (fail closed).
  if (!isPlaybookConfig(config)) return;
  if (patch.trigger !== undefined || patch.schedule !== undefined || patch.steps !== undefined) {
    throw new AppError(409, "A playbook is frozen: its steps, trigger and schedule cannot be edited. Capture a new playbook instead.");
  }
}

export interface CapturedPlaybook {
  pipelineId: string;
  companyId: string;
  name: string;
  sourceRunId: string;
  cap: JobBudget;
  capSource: PlaybookMarker["capSource"];
  definitionDigest: string;
  agentsDigest: string;
}

export const captureSchema = z.object({
  runId: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(120).optional(),
}).strict();

export async function capturePlaybook(
  actor: { tenantId: string; userId: string; role?: string },
  input: z.infer<typeof captureSchema>,
): Promise<CapturedPlaybook> {
  const scope = { pipeline: { company: memberCompany(actor) } };
  return tenantTx(async (tx) => {
    const run = await tx.run.findFirst({
      where: { id: input.runId, ...scope },
      select: {
        id: true, status: true, state: true, resultStatus: true, tenantId: true, workspaceId: true,
        ownerUserId: true, deliveryApprovedAt: true, deliveryApprovedById: true,
        jobBudget: true, budgetUsd: true, costUsd: true, retryCount: true, createdAt: true,
        trigger: true,
        steps: { select: { status: true, agentId: true, promptTokens: true, completionTokens: true } },
        approvals: { select: { status: true, type: true, metadata: true } },
        pipeline: {
          select: {
            id: true, name: true, description: true, companyId: true, steps: true, pipelineType: true,
            managerAgentId: true, maxDelegationDepth: true, updatedAt: true, config: true,
            company: { select: { tenantId: true, status: true } },
          },
        },
      },
    });
    if (!run || run.pipeline.company.tenantId !== actor.tenantId) throw new AppError(404, "Run not found");
    if (run.tenantId && run.tenantId !== actor.tenantId) throw new AppError(404, "Run not found");
    if (run.workspaceId && run.workspaceId !== run.pipeline.companyId) throw new AppError(409, "Run scope does not match its workspace");
    if (!isAdminPlus(actor.role) && (run.ownerUserId === null || run.ownerUserId !== actor.userId)) {
      throw new AppError(403, "Only the run owner or an admin can save it as a playbook");
    }
    if (run.pipeline.company.status === "ARCHIVED") throw new AppError(409, "The workspace is archived");
    if (isPlaybookConfig(run.pipeline.config)) {
      throw new AppError(409, "Save the original job's run, not a playbook replay");
    }

    // Successful.
    if (run.status !== "COMPLETED" || (run.state != null && run.state !== "COMPLETED") ||
        (run.resultStatus === "UNVERIFIED" && !(await runHasNothingToCheck(tx, run.id, actor.tenantId)))) {
      throw new AppError(409, "Only a successfully completed run can become a playbook");
    }
    if (!run.steps.length || run.steps.some((s) => s.status !== "COMPLETED")) {
      throw new AppError(409, "Every step of the run must have completed");
    }
    // Authorized: a human started it, every gated action was approved, a human approved the delivery.
    // trigger "manual" is written only by the manual start paths; an owner can be assigned later, so both are required.
    if (!run.ownerUserId || run.trigger !== "manual") throw new AppError(409, "Only a run started by a person can become a playbook");
    // A site permission question says nothing about the run (open-gate.ts).
    if (run.approvals.some((a) => a.status !== "APPROVED" && !isPermissionQuestion(a))) {
      throw new AppError(409, "Every approval in the run must have been approved");
    }
    if (!run.deliveryApprovedAt || !run.deliveryApprovedById) {
      throw new AppError(409, "Approve the run's delivery before saving it as a playbook");
    }
    // Within its own limits.
    const parsed = parseJobBudget(run.jobBudget);
    if (!parsed.ok) throw new AppError(409, "The run's stored budget is invalid");
    const usd = decimalToNumber(run.costUsd) ?? 0;
    const tokens = sumStepTokens(run.steps);
    if (parsed.budget) {
      const verdict = evaluateJobBudget(parsed.budget,
        { usd, tokens, steps: run.steps.length, elapsedMs: 0, retries: run.retryCount }, { strict: true });
      if (verdict.action === "stop") throw new AppError(409, "The run went over its own limits");
    }
    const budgetUsd = decimalToNumber(run.budgetUsd);
    if (budgetUsd !== null && usd > budgetUsd) throw new AppError(409, "The run went over its own limits");

    // Frozen as run: definition and agents unchanged since the run was created.
    if (run.pipeline.updatedAt > run.createdAt) {
      throw new AppError(409, "The job's steps changed after this run. Save a run made with the current steps.");
    }
    const agents = await tx.agent.findMany({ where: { companyId: run.pipeline.companyId, company: { tenantId: actor.tenantId } }, select: { id: true, updatedAt: true } });
    const present = new Set(agents.map((a) => a.id));
    if (agents.some((a) => a.updatedAt > run.createdAt) || run.steps.some((st) => st.agentId && !present.has(st.agentId))) {
      throw new AppError(409, "The workspace's agents changed after this run. Save a run made with the current agents.");
    }
    const existing = await tx.pipeline.findFirst({
      where: { companyId: run.pipeline.companyId, company: { tenantId: actor.tenantId }, config: { path: ["playbook", "sourceRunId"], equals: run.id } },
      select: { id: true },
    });
    if (existing) throw new AppError(409, "This run was already saved as a playbook");

    const { cap, capSource } = inheritCap({ jobBudget: parsed.budget, budgetUsd, observedSteps: run.steps.length, observedUsd: usd });
    const def = {
      steps: run.pipeline.steps, pipelineType: run.pipeline.pipelineType,
      managerAgentId: run.pipeline.managerAgentId, maxDelegationDepth: run.pipeline.maxDelegationDepth,
    };
    const marker: PlaybookMarker = {
      v: PLAYBOOK_VERSION,
      sourceRunId: run.id,
      sourcePipelineId: run.pipeline.id,
      capturedBy: actor.userId,
      capturedAt: new Date().toISOString(),
      definitionDigest: definitionDigest(def),
      agentsDigest: agentsDigest(agents),
      cap,
      capSource,
    };
    markerSchema.parse(marker);
    const name = (input.name ?? `${run.pipeline.name} (playbook)`).slice(0, 120);
    const created = await tx.pipeline.create({
      data: {
        companyId: run.pipeline.companyId,
        name,
        description: run.pipeline.description,
        trigger: "MANUAL",
        schedule: null,
        enabled: false,
        pipelineType: def.pipelineType,
        managerAgentId: def.managerAgentId,
        maxDelegationDepth: def.maxDelegationDepth,
        steps: (def.steps ?? []) as Prisma.InputJsonValue,
        config: { playbook: marker } as unknown as Prisma.InputJsonValue,
      },
      select: { id: true, steps: true, pipelineType: true, managerAgentId: true, maxDelegationDepth: true },
    });
    if (definitionDigest(created) !== marker.definitionDigest) throw new AppError(500, "Playbook copy did not match its source");
    await tx.activityLog.create({
      data: {
        tenantId: actor.tenantId,
        actor: actor.userId,
        action: "playbook.capture",
        resource: "pipeline",
        resourceId: created.id,
        details: {
          sourceRunId: run.id, sourcePipelineId: run.pipeline.id,
          deliveryApprovedById: run.deliveryApprovedById, approvals: run.approvals.length,
          definitionDigest: marker.definitionDigest, agentsDigest: marker.agentsDigest,
          cap, capSource,
        } as Prisma.InputJsonValue,
      },
    });
    return {
      pipelineId: created.id, companyId: run.pipeline.companyId, name, sourceRunId: run.id,
      cap, capSource, definitionDigest: marker.definitionDigest, agentsDigest: marker.agentsDigest,
    };
  }, { isolationLevel: "Serializable" }).catch((err: unknown) => {
    if ((err as { code?: string })?.code === "P2034") throw new AppError(409, "The run changed while saving. Try again.");
    throw err;
  });
}

/** True for any pipeline config that carries a playbook marker, valid or damaged. */
export function isPlaybookConfig(config: unknown): boolean {
  return !!config && typeof config === "object" && !Array.isArray(config) &&
    Object.hasOwn(config, "playbook");
}

/**
 * Runner gate (execution start, every trigger path). Returns a refusal reason, or null when the run may execute.
 * Ordinary pipelines always pass. Pure apart from its arguments: the runner already loaded the company agents.
 */
export function playbookRunRefusal(run: {
  trigger: string;
  jobBudget: unknown;
  pipeline: DefinitionFields & { trigger: string; config: unknown; company: { agents: ReadonlyArray<{ id: string; updatedAt: Date }> } };
}): string | null {
  if (!isPlaybookConfig(run.pipeline.config)) return null;
  let marker: PlaybookMarker | null;
  try { marker = readPlaybookMarker(run.pipeline.config); } catch { return "playbook_damaged"; }
  if (!marker) return "playbook_damaged";
  if (run.trigger !== "manual" || run.pipeline.trigger !== "MANUAL") return "playbook_not_manual";
  if (definitionDigest(run.pipeline) !== marker.definitionDigest) return "playbook_definition_changed";
  if (agentsDigest(run.pipeline.company.agents) !== marker.agentsDigest) return "playbook_agents_changed";
  const parsed = parseJobBudget(run.jobBudget);
  if (!parsed.ok || !parsed.budget) return "playbook_over_cap";
  for (const key of CAP_KEYS) {
    const limit = marker.cap[key];
    if (limit === undefined) continue;
    const v = parsed.budget[key];
    if (v === undefined || v > limit) return "playbook_over_cap";
  }
  return null;
}
