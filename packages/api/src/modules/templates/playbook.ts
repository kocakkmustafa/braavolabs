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
 *   - neither the pipeline, nor any agent, the settings or the agents' MCP permissions of
 *     the company changed after the run was created, so the definition and the permissions
 *     captured are the ones the run actually used;
 *   - the company is not ARCHIVED and no playbook was already captured from this run.
 *
 * Inheritance:
 *   - permissions: the playbook pins the company's agent set (ids + updatedAt), its settings
 *     and its agents' MCP bindings and preferences (playbook-pins.ts). Any change makes the
 *     replay refuse; capture again from a fresh approved run;
 *   - cap: the run's job budget (and legacy budgetUsd as maxUsd, the lower wins). When
 *     the run had no step limit, maxSteps is the observed step count. No approval or
 *     spend grant is carried: a replay asks for its own approvals.
 *
 * Replay (playbookReplayBudget, called by POST /pipelines/:id/run before the quota
 * claim): the playbook marker must parse, the definition and workspace digests must still
 * match, the trigger must be MANUAL, and the requested budget may only TIGHTEN the
 * cap: a dimension above the cap is refused (409), a missing one is filled from the
 * cap. PATCH and revision restore refuse trigger/schedule/steps edits (assertPlaybookEdit);
 * the runner refuses, at execution start, any playbook run that was not started by hand
 * or whose stored budget is not within the cap (playbookRunRefusal), so a start path that
 * bypasses POST /run (scheduler, webhook) still cannot run it.
 *
 * A playbook that arrives in a team file or template (importedPlaybookConfig) keeps its cap and the MANUAL rule. It pins
 * nothing else, its steps included: a file carries no instructions, so they are written afresh in the new workspace.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { memberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { ROLE_RANK, type AppRole } from "../../lib/rbac";
import { AppError } from "../../middleware/error";
import { isPermissionQuestion } from "../approval/open-gate";
import { afterCursorWhere, decodeCursor, encodeCursor, LIST_ORDER, parseLimit } from "../run/list-cursor";
import { runHasNothingToCheck } from "../run/machine-check";
import { evaluateJobBudget, JobBudgetSchema, parseJobBudget, sumStepTokens, type JobBudget } from "../run/job-budget";
import {
  agentsDigest, authorityChangedSince, authorityDigest, digestOf, settingsDigest, SETTINGS_SELECT, workspacePins,
  type PinnedSettings, type WorkspacePins,
} from "./playbook-pins";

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
  /** Owner of the source run: whose connector permissions `authorityDigest` covers. */
  permissionsOf: z.string().min(1).max(200),
  capturedAt: z.string().datetime(),
  definitionDigest: digest,
  agentsDigest: digest,
  settingsDigest: digest,
  authorityDigest: digest,
  cap: capSchema,
  capSource: z.object(Object.fromEntries(CAP_KEYS.map((k) => [k, z.enum(["inherited", "observed"]).optional()])) as
    Record<CapKey, z.ZodOptional<z.ZodEnum<{ inherited: "inherited"; observed: "observed" }>>>).strict(),
}).strict();

export type PlaybookMarker = z.infer<typeof markerSchema>;

/** A playbook that came in a team file or template: the cap travels, the source workspace's pins do not. */
const importedSchema = z.object({
  v: z.literal(PLAYBOOK_VERSION),
  imported: z.literal(true),
  importedAt: z.string().datetime(),
  cap: capSchema,
}).strict();
export type ImportedPlaybookMarker = z.infer<typeof importedSchema>;
type AnyMarker = PlaybookMarker | ImportedPlaybookMarker;

interface DefinitionFields {
  steps: unknown;
  pipelineType: string;
  managerAgentId: string | null;
  maxDelegationDepth: number;
}

/** What runs: steps and topology. Name, description and enabled are presentation only. */
export function definitionDigest(p: DefinitionFields): string {
  return digestOf({
    steps: p.steps ?? [], pipelineType: p.pipelineType,
    managerAgentId: p.managerAgentId ?? null, maxDelegationDepth: p.maxDelegationDepth,
  });
}

/** The extended client, typed like a transaction: the pins only read through it. */
const db = prisma as unknown as Prisma.TransactionClient;

/** Why a playbook cannot be replayed. The code is stable for clients; the English text is for the API reader. */
const REFUSALS = {
  playbook_damaged: "This playbook is damaged and cannot be replayed. Capture it again from an approved run.",
  playbook_not_manual: "A playbook runs only when started by hand.",
  playbook_definition_changed: "This playbook's steps changed after it was captured. Capture it again from an approved run.",
  playbook_agents_changed: "The workspace's agents or their permissions changed after this playbook was captured. Capture it again from an approved run.",
  playbook_settings_changed: "The workspace's settings changed after this playbook was captured. Capture it again from an approved run.",
  playbook_permissions_changed: "What the workspace's agents may do through their connectors changed after this playbook was captured. Capture it again from an approved run.",
  playbook_over_cap: "The run's limits are above this playbook's replay limit.",
} as const;
export type PlaybookRefusal = keyof typeof REFUSALS;
const refusal = (code: PlaybookRefusal) => new AppError(409, REFUSALS[code], undefined, code);

/** The marker of any playbook, captured here or imported; null for an ordinary pipeline. A present but malformed marker throws. */
export function readAnyPlaybookMarker(config: unknown): AnyMarker | null {
  if (!isPlaybookConfig(config)) return null;
  const raw = (config as Record<string, unknown>).playbook;
  const isImported = !!raw && typeof raw === "object" && Object.hasOwn(raw, "imported");
  const parsed = (isImported ? importedSchema : markerSchema).safeParse(raw);
  if (!parsed.success) throw refusal("playbook_damaged");
  return parsed.data;
}

/** The marker of a playbook captured in this workspace; null for an ordinary pipeline and for an imported playbook, which has no source run here. */
export function readPlaybookMarker(config: unknown): PlaybookMarker | null {
  const marker = readAnyPlaybookMarker(config);
  return marker && !("imported" in marker) ? marker : null;
}

/** The config an imported playbook is created with. `cap` was validated by portable-snapshot.ts. */
export function importedPlaybookConfig(cap: JobBudget): { playbook: ImportedPlaybookMarker } {
  return { playbook: importedSchema.parse({
    v: PLAYBOOK_VERSION, imported: true, importedAt: new Date().toISOString(), cap,
  }) };
}

/** First pin that no longer matches; an imported playbook has none. Pure. */
function pinRefusal(marker: AnyMarker, now: Partial<WorkspacePins>): PlaybookRefusal | null {
  if ("imported" in marker) return null;
  if (now.agentsDigest !== undefined && now.agentsDigest !== marker.agentsDigest) return "playbook_agents_changed";
  if (now.settingsDigest !== undefined && now.settingsDigest !== marker.settingsDigest) return "playbook_settings_changed";
  if (now.authorityDigest !== undefined && now.authorityDigest !== marker.authorityDigest) return "playbook_permissions_changed";
  return null;
}

/** Why this playbook cannot be replayed now, or null. Pure; `pins` is null when the workspace could not be read. */
function replayRefusal(pipeline: DefinitionFields & { trigger: string }, marker: AnyMarker, pins: WorkspacePins | null): PlaybookRefusal | null {
  if (pipeline.trigger !== "MANUAL") return "playbook_not_manual";
  if ("imported" in marker) return null;
  if (definitionDigest(pipeline) !== marker.definitionDigest) return "playbook_definition_changed";
  return pins ? pinRefusal(marker, pins) : "playbook_agents_changed";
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
      throw new AppError(409, `The requested ${key} (${asked}) is above this playbook's replay limit (${limit}).`, undefined, "playbook_over_cap");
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
  const marker = readAnyPlaybookMarker(pipeline.config);
  if (!marker) return requested;
  const pins = "imported" in marker ? null : await runWithTenant(tenantId, () => workspacePins(db, tenantId, pipeline.companyId, marker.permissionsOf));
  const reason = replayRefusal(pipeline, marker, pins);
  if (reason) throw refusal(reason);
  return replayBudget(marker.cap, requested);
}

/**
 * PATCH / revision-restore freeze: a playbook's trigger, schedule and steps cannot be edited. The steps of an imported one
 * can: nobody ran them here yet, and its limit holds whatever they say. Saving its first good run freezes them.
 */
export function assertPlaybookEdit(config: unknown, patch: { trigger?: unknown; schedule?: unknown; steps?: unknown }): void {
  // A damaged marker still marks a playbook: stay frozen (fail closed).
  if (!isPlaybookConfig(config)) return;
  const raw = (config as Record<string, unknown>).playbook;
  const stepsFrozen = !importedSchema.safeParse(raw).success;
  if (patch.trigger !== undefined || patch.schedule !== undefined || (stepsFrozen && patch.steps !== undefined)) {
    throw new AppError(409, "A playbook is frozen: its steps, trigger and schedule cannot be edited. Capture a new playbook instead.", undefined, "playbook_frozen");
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
  settingsDigest: string;
  authorityDigest: string;
}

/** Why a run cannot be saved. Sent as `playbook_capture_<key>`, stable for clients. */
const CAPTURE_REFUSALS = {
  scope_mismatch: "Run scope does not match its workspace",
  archived: "The workspace is archived",
  is_playbook: "Save the original job's run, not a playbook replay",
  not_completed: "Only a successfully completed run can become a playbook",
  step_failed: "Every step of the run must have completed",
  not_by_person: "Only a run started by a person can become a playbook",
  approval_open: "Every approval in the run must have been approved",
  delivery_not_approved: "Approve the run's delivery before saving it as a playbook",
  budget_invalid: "The run's stored budget is invalid",
  over_limits: "The run went over its own limits",
  job_changed: "The job's steps changed after this run. Save a run made with the current steps.",
  agents_changed: "The workspace's agents changed after this run. Save a run made with the current agents.",
  settings_changed: "The workspace's settings changed after this run. Save a run made with the current settings.",
  permissions_changed: "What the workspace's agents may do through their connectors changed after this run. Save a run made with the current permissions.",
  already_saved: "This run was already saved as a playbook",
  busy: "The run changed while saving. Try again.",
} as const;
const cannotCapture = (why: keyof typeof CAPTURE_REFUSALS) =>
  new AppError(409, CAPTURE_REFUSALS[why], undefined, `playbook_capture_${why}`);

/**
 * How long the run's last leg took. `timeoutMs` bounds one leg (job-budget.ts) and the runner rewrites startedAt at every
 * pickup, so this is the part that can be proved afterwards. Null when the times are missing or out of order.
 */
export function lastLegMs(run: { startedAt: Date | null; completedAt: Date | null }): number | null {
  if (!run.startedAt || !run.completedAt) return null;
  const ms = run.completedAt.getTime() - run.startedAt.getTime();
  return ms >= 0 ? ms : null;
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
        trigger: true, startedAt: true, completedAt: true,
        steps: { select: { status: true, agentId: true, promptTokens: true, completionTokens: true } },
        approvals: { select: { status: true, type: true, metadata: true } },
        pipeline: {
          select: {
            id: true, name: true, description: true, companyId: true, steps: true, pipelineType: true,
            managerAgentId: true, maxDelegationDepth: true, updatedAt: true, config: true,
            company: { select: { tenantId: true, status: true, updatedAt: true, ...SETTINGS_SELECT } },
          },
        },
      },
    });
    if (!run || run.pipeline.company.tenantId !== actor.tenantId) throw new AppError(404, "Run not found");
    if (run.tenantId && run.tenantId !== actor.tenantId) throw new AppError(404, "Run not found");
    if (run.workspaceId && run.workspaceId !== run.pipeline.companyId) throw cannotCapture("scope_mismatch");
    if (!isAdminPlus(actor.role) && (run.ownerUserId === null || run.ownerUserId !== actor.userId)) {
      throw new AppError(403, "Only the run owner or an admin can save it as a playbook", undefined, "playbook_capture_not_owner");
    }
    if (run.pipeline.company.status === "ARCHIVED") throw cannotCapture("archived");
    // A replay of an imported playbook may be saved: its first good run is what proves it in this workspace.
    if (readPlaybookMarker(run.pipeline.config)) {
      throw cannotCapture("is_playbook");
    }

    // Successful.
    if (run.status !== "COMPLETED" || (run.state != null && run.state !== "COMPLETED") ||
        (run.resultStatus === "UNVERIFIED" && !(await runHasNothingToCheck(tx, run.id, actor.tenantId)))) {
      throw cannotCapture("not_completed");
    }
    if (!run.steps.length || run.steps.some((s) => s.status !== "COMPLETED")) {
      throw cannotCapture("step_failed");
    }
    // Authorized: a human started it, every gated action was approved, a human approved the delivery.
    // trigger "manual" is written only by the manual start paths; an owner can be assigned later, so both are required.
    if (!run.ownerUserId || run.trigger !== "manual") throw cannotCapture("not_by_person");
    // A site permission question says nothing about the run (open-gate.ts).
    if (run.approvals.some((a) => a.status !== "APPROVED" && !isPermissionQuestion(a))) {
      throw cannotCapture("approval_open");
    }
    if (!run.deliveryApprovedAt || !run.deliveryApprovedById) {
      throw cannotCapture("delivery_not_approved");
    }
    // Within its own limits.
    const parsed = parseJobBudget(run.jobBudget);
    if (!parsed.ok) throw cannotCapture("budget_invalid");
    const usd = decimalToNumber(run.costUsd) ?? 0;
    const tokens = sumStepTokens(run.steps);
    if (parsed.budget) {
      const elapsedMs = lastLegMs(run);
      if (parsed.budget.timeoutMs !== undefined && elapsedMs === null) throw cannotCapture("over_limits");
      const verdict = evaluateJobBudget(parsed.budget,
        { usd, tokens, steps: run.steps.length, elapsedMs: elapsedMs ?? 0, retries: run.retryCount }, { strict: true });
      if (verdict.action === "stop") throw cannotCapture("over_limits");
    }
    const budgetUsd = decimalToNumber(run.budgetUsd);
    if (budgetUsd !== null && usd > budgetUsd) throw cannotCapture("over_limits");

    // Frozen as run: definition and agents unchanged since the run was created.
    if (run.pipeline.updatedAt > run.createdAt) {
      throw cannotCapture("job_changed");
    }
    const agents = await tx.agent.findMany({ where: { companyId: run.pipeline.companyId, company: { tenantId: actor.tenantId } }, select: { id: true, updatedAt: true, tools: true } });
    const present = new Set(agents.map((a) => a.id));
    if (agents.some((a) => a.updatedAt > run.createdAt) || run.steps.some((st) => st.agentId && !present.has(st.agentId))) {
      throw cannotCapture("agents_changed");
    }
    const { company } = run.pipeline;
    if (company.updatedAt > run.createdAt) throw cannotCapture("settings_changed");
    const permissionsOf = run.ownerUserId;
    if (await authorityChangedSince(tx, actor.tenantId, run.pipeline.companyId, agents, permissionsOf, run.createdAt)) throw cannotCapture("permissions_changed");
    const existing = await tx.pipeline.findFirst({
      where: { companyId: run.pipeline.companyId, company: { tenantId: actor.tenantId }, config: { path: ["playbook", "sourceRunId"], equals: run.id } },
      select: { id: true },
    });
    if (existing) throw cannotCapture("already_saved");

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
      permissionsOf,
      capturedAt: new Date().toISOString(),
      definitionDigest: definitionDigest(def),
      agentsDigest: agentsDigest(agents),
      settingsDigest: settingsDigest(company),
      authorityDigest: await authorityDigest(tx, actor.tenantId, run.pipeline.companyId, agents, permissionsOf),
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
          settingsDigest: marker.settingsDigest, authorityDigest: marker.authorityDigest,
          cap, capSource,
        } as Prisma.InputJsonValue,
      },
    });
    return {
      pipelineId: created.id, companyId: run.pipeline.companyId, name, sourceRunId: run.id,
      cap, capSource, definitionDigest: marker.definitionDigest, agentsDigest: marker.agentsDigest,
      settingsDigest: marker.settingsDigest, authorityDigest: marker.authorityDigest,
    };
  }, { isolationLevel: "Serializable" }).catch((err: unknown) => {
    if ((err as { code?: string })?.code === "P2034") throw cannotCapture("busy");
    throw err;
  });
}

/** True for any pipeline config that carries a playbook marker, valid or damaged. */
export function isPlaybookConfig(config: unknown): boolean {
  return !!config && typeof config === "object" && !Array.isArray(config) &&
    Object.hasOwn(config, "playbook");
}

interface GatedRun {
  trigger: string;
  jobBudget: unknown;
  pipeline: DefinitionFields & {
    trigger: string; config: unknown;
    company: PinnedSettings & { id: string; agents: ReadonlyArray<{ id: string; updatedAt: Date; tools?: unknown }> };
  };
}

/**
 * Runner gate (execution start, every trigger path), the part that needs no read: the runner already loaded the company
 * and its agents. Returns a refusal reason, or null. Ordinary pipelines always pass.
 */
export function playbookRunRefusal(run: GatedRun): PlaybookRefusal | null {
  let marker: AnyMarker | null;
  try { marker = readAnyPlaybookMarker(run.pipeline.config); } catch { return "playbook_damaged"; }
  if (!marker) return null;
  if (run.trigger !== "manual" || run.pipeline.trigger !== "MANUAL") return "playbook_not_manual";
  if (!("imported" in marker) && definitionDigest(run.pipeline) !== marker.definitionDigest) return "playbook_definition_changed";
  const { company } = run.pipeline;
  const changed = pinRefusal(marker, { agentsDigest: agentsDigest(company.agents), settingsDigest: settingsDigest(company) });
  if (changed) return changed;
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

/** The whole runner gate: playbookRunRefusal, then the agents' connector permissions as they are now. */
export async function playbookRunGate(run: GatedRun, tenantId: string): Promise<PlaybookRefusal | null> {
  const refused = playbookRunRefusal(run);
  if (refused) return refused;
  const marker = readPlaybookMarker(run.pipeline.config);
  if (!marker) return null;
  const { id: companyId, agents } = run.pipeline.company;
  return pinRefusal(marker, { authorityDigest: await runWithTenant(tenantId, () => authorityDigest(db, tenantId, companyId, agents, marker.permissionsOf)) });
}

export const listPlaybooksSchema = z.object({
  companyId: z.string().min(1).max(200).optional(),
  /** Only the playbook saved from this run: tells a client whether the run is saved already. */
  runId: z.string().min(1).max(200).optional(),
  cursor: z.string().max(256).optional(),
  limit: z.string().max(4).optional(),
}).strict();

export interface PlaybookListItem {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  createdAt: string;
  stepCount: number;
  /** Null for an imported or damaged playbook. */
  sourceRunId: string | null;
  imported: boolean;
  cap: JobBudget | null;
  capSource: PlaybookMarker["capSource"] | null;
  /** Null when it can be started now, else why not. */
  refusal: PlaybookRefusal | null;
}

/** The playbooks of the caller's workspaces, newest first. A damaged or outdated one is listed too, with its reason. */
export async function listPlaybooks(
  actor: { tenantId: string; userId: string }, query: z.infer<typeof listPlaybooksSchema>,
): Promise<{ items: PlaybookListItem[]; nextCursor: string | null }> {
  const limit = parseLimit(query.limit, 50);
  const after = query.cursor === undefined ? null : decodeCursor(query.cursor);
  if (limit === null || (query.cursor !== undefined && !after)) throw new AppError(400, "Invalid page");
  const rows = await prisma.pipeline.findMany({
    where: {
      company: memberCompany(actor),
      ...(query.companyId ? { companyId: query.companyId } : {}),
      AND: [
        { config: { path: ["playbook"], not: Prisma.DbNull } },
        ...(query.runId ? [{ config: { path: ["playbook", "sourceRunId"], equals: query.runId } }] : []),
        ...(after ? [afterCursorWhere(after)] : []),
      ],
    },
    orderBy: LIST_ORDER, take: limit + 1,
    select: {
      id: true, companyId: true, name: true, description: true, createdAt: true, trigger: true, config: true,
      steps: true, pipelineType: true, managerAgentId: true, maxDelegationDepth: true,
    },
  });
  const page = rows.slice(0, limit);
  // The pins belong to one company and one run owner; rows that share both share one read.
  const pins = new Map<string, WorkspacePins | null>();
  const items: PlaybookListItem[] = [];
  for (const p of page) {
    let marker: AnyMarker | null = null;
    try { marker = readAnyPlaybookMarker(p.config); } catch { /* listed as damaged */ }
    const captured = marker && !("imported" in marker) ? marker : null;
    const key = captured ? `${p.companyId}|${captured.permissionsOf}` : "";
    if (captured && !pins.has(key)) pins.set(key, await workspacePins(db, actor.tenantId, p.companyId, captured.permissionsOf));
    items.push({
      id: p.id, companyId: p.companyId, name: p.name, description: p.description, createdAt: p.createdAt.toISOString(),
      stepCount: Array.isArray(p.steps) ? p.steps.length : 0,
      sourceRunId: captured?.sourceRunId ?? null, imported: !!marker && !captured,
      cap: marker?.cap ?? null, capSource: captured?.capSource ?? null,
      refusal: marker ? replayRefusal(p, marker, pins.get(key) ?? null) : "playbook_damaged",
    });
  }
  return { items, nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]) : null };
}
