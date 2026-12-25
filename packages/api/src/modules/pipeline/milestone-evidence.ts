/**
 * AJS-09 (BRA-416): stage progress needs independent milestone evidence.
 *
 * A pipeline step whose `config.milestone` is set closes a stage. No step of a
 * LATER stage (a higher `order`) runs until an independent verifier has
 * published a pass record for that milestone. The record is bound to tenant,
 * company, run, step index, plan version and the SHA-256 of the milestone
 * step's latest COMPLETED output, and it must be issued after that output was
 * written. A rerun of the milestone step changes its output or completion time
 * and therefore needs new evidence. The worker and the run owner can never be
 * the verifier.
 *
 * Trust boundary (same as goal verification, EK2-02): the verifier publishes
 * with scripts/milestone-verification.mjs on its own host into a directory the
 * API sees read-only. The API has no write path for these records; the run
 * owner, the agent and the client cannot create one.
 *
 * MILESTONE_EVIDENCE_GATE (default OFF, only the literal "true", read at call
 * time). OFF: nothing is read and behaviour is unchanged. The gate sits in
 * `executeStep`, which every path (sequential and parallel runner, /resume,
 * /continue, retry, /steps/:id/rerun) passes. The runner pins the plan before the
 * first step (pinMilestonePlan). A hierarchical manager delegates freely: no
 * delegation is bound to a plan step, so evidence cannot be enforced there and
 * hierarchicalMilestoneRefusal refuses such a run (like the step approval gate).
 * Limits: a milestone removed BEFORE the flag was turned on leaves no trace, so let
 * active runs finish before enabling it; a redelivered run whose steps are all
 * done but which was never finalized is refused too when its plan changed.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { canonicalize } from "../approval/exact-action";

export const MILESTONE_DIR = "/run/braavolabs/milestone-verification";
/** Longest validity of one pass record. Revocation is the verifier deleting it (read on every gate). */
export const MAX_EVIDENCE_MS = 7 * 24 * 60 * 60 * 1000;

export function isMilestoneEvidenceGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MILESTONE_EVIDENCE_GATE === "true";
}

/** Fail closed: anything but an explicit "no" counts as set. A config that is not an object sets nothing. */
function isSet(config: unknown, key: "milestone" | "approveBefore"): boolean {
  if (config === undefined || config === null) return false;
  if (typeof config !== "object" || Array.isArray(config)) return false;
  const v = (config as Record<string, unknown>)[key];
  if (v === undefined || v === null || v === false || v === 0) return false;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    return !(t === "" || t === "false" || t === "0" || t === "no");
  }
  return true;
}

/** The step closes a stage: later stages wait for the independent record of its result. */
export const isMilestoneStep = (config: unknown): boolean => isSet(config, "milestone");

/** A person approves before the stage of this step starts (stage-approval.ts). */
export const isApproveBeforeStep = (config: unknown): boolean => isSet(config, "approveBefore");

const isGateStep = (config: unknown) => isMilestoneStep(config) || isApproveBeforeStep(config);

/** The output binding. scripts/milestone-verification.mjs computes the same value. */
export function milestoneOutputSha256(output: unknown): string {
  return createHash("sha256")
    .update("milestone-output.v1\n")
    .update(canonicalize(output ?? null))
    .digest("hex");
}

export function milestoneKey(tenantId: string, companyId: string, runId: string, stepIndex: number): string {
  return createHash("sha256")
    .update(JSON.stringify(["milestone-v1", tenantId, companyId, runId, stepIndex]))
    .digest("hex");
}

const id = z.string().regex(/^[\w-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const record = z.strictObject({
  tenantId: id,
  companyId: id,
  runId: id,
  stepIndex: z.number().int().nonnegative(),
  planVersion: z.number().int().positive(),
  outputSha256: digest,
  evidenceSha256: digest,
  verifierId: id,
  verdict: z.literal("pass"),
  issuedAt: z.number().int().safe().positive(),
  expiresAt: z.number().int().safe().positive(),
});

export interface MilestoneRow {
  status: string;
  output: unknown;
  completedAt: Date | null;
  agentId: string | null;
  /** Outputs of EVERY completed row of this position: the runner may hand any of them to the next stage. */
  completedOutputs: unknown[];
}

export interface MilestoneGateInput {
  tenantId: string;
  companyId: string;
  runId: string;
  ownerUserId: string | null;
  planVersion: number;
  /** The STORED pipeline definition (never the caller's step), ordered like the runner. */
  steps: unknown;
  stepIndex: number;
  stepName: string;
}

export interface MilestoneGateDeps {
  latestRow: (runId: string, stepIndex: number, tenantId: string) => Promise<MilestoneRow | null>;
  /**
   * Returns the plan hash pinned for this run. With `candidate` and no pin yet, pins it first (one winner), or
   * returns LATE_PIN when the run already has steps: what those ran under is unknown.
   * Pins live in activity_log (append-only, server-written); no schema change.
   * The pipeline row is editable while a run lives; the pin keeps a removed or moved milestone from opening a stage.
   */
  pinnedPlan: (runId: string, tenantId: string, candidate: string | null) => Promise<string | null>;
  read: (path: string) => Promise<string>;
  now: () => number;
}

/** `waiting`: only the independent record is missing, so the stage can still open (milestone-evidence.md). */
export type MilestoneGateResult = { proceed: true } | { proceed: false; message: string; waiting?: true; milestone?: string };

const COMPLETED_CAP = 50;

async function latestRunStep(runId: string, stepIndex: number, tenantId: string): Promise<MilestoneRow | null> {
  return tenantTx(async (tx) => {
    const scope = { runId, stepIndex, run: { pipeline: { company: { tenantId } } } };
    const latest = await tx.runStep.findFirst({
      where: scope,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { status: true, output: true, completedAt: true, agentId: true },
    });
    if (!latest) return null;
    const done = await tx.runStep.findMany({ where: { ...scope, status: "COMPLETED" }, select: { output: true }, take: COMPLETED_CAP + 1 });
    return { ...latest, completedOutputs: done.map((r) => r.output) };
  });
}

const PIN_ACTION = "run.milestone_plan_pinned";

/** pinnedPlan's answer for a run that started work before its plan was pinned; never equal to a hash. */
export const LATE_PIN = "late-pin";

/** One fixed row id per run: the primary key lets exactly one concurrent first pin win. */
export function milestonePinId(tenantId: string, runId: string): string {
  return `mpin_${createHash("sha256").update(JSON.stringify(["milestone-plan-pin-v1", tenantId, runId])).digest("hex")}`;
}

/** The pinned plan of a run, null when it has none. */
export async function pinnedPlanIn(tx: Prisma.TransactionClient, runId: string, tenantId: string): Promise<string | null> {
  const rows = await tx.activityLog.findMany({ where: { tenantId, resource: "run", resourceId: runId, action: PIN_ACTION }, select: { details: true } });
  if (!rows.length) return null;
  const hashes = new Set(rows.map((r) => (r.details as { planSha256?: unknown } | null)?.planSha256));
  const [hash] = hashes;
  return hashes.size === 1 && typeof hash === "string" ? hash : "unreadable";
}

async function pinnedRunPlan(runId: string, tenantId: string, candidate: string | null): Promise<string | null> {
  // ReadCommitted: after waiting on another first pin, the re-read must see the winner's row.
  return tenantTx(async (tx) => {
    const where = { tenantId, resource: "run", resourceId: runId, action: PIN_ACTION };
    const read = () => pinnedPlanIn(tx, runId, tenantId);
    const pinned = await read();
    if (pinned !== null || candidate === null) return pinned;
    const started = await tx.runStep.findFirst({ where: { runId, run: { pipeline: { company: { tenantId } } } }, select: { id: true } });
    // Re-read first: a sibling step may have pinned and opened its row since the read above.
    if (started) return (await read()) ?? LATE_PIN;
    await tx.activityLog.createMany({
      data: [{ ...where, id: milestonePinId(tenantId, runId), actor: "system", details: { planSha256: candidate } }],
      skipDuplicates: true,
    });
    return (await read()) ?? "unreadable";
  }, { isolationLevel: "ReadCommitted" });
}

/** Hash of the whole stored plan in runner order: any edit while the run lives changes it. */
export function milestonePlanSha256(sorted: unknown[]): string {
  return createHash("sha256").update("milestone-plan.v1\n").update(canonicalize(sorted)).digest("hex");
}

export const defaultMilestoneDeps: MilestoneGateDeps = {
  latestRow: latestRunStep,
  pinnedPlan: pinnedRunPlan,
  read: (path) => readFile(path, "utf8"),
  now: () => Date.now(),
};

/** Reads and checks one record; null when it does not prove this exact output. */
export async function readMilestoneEvidence(
  scope: Omit<MilestoneGateInput, "steps" | "stepName"> & { milestoneIndex: number },
  row: MilestoneRow,
  deps: Pick<MilestoneGateDeps, "read" | "now">,
) {
  if (row.status !== "COMPLETED" || !row.completedAt) return null;
  if (row.completedOutputs.length === 0 || row.completedOutputs.length > COMPLETED_CAP) return null;
  const { tenantId, companyId, runId, planVersion, ownerUserId, milestoneIndex } = scope;
  try {
    const raw = await deps.read(`${MILESTONE_DIR}/${milestoneKey(tenantId, companyId, runId, milestoneIndex)}.json`);
    const r = record.parse(JSON.parse(raw));
    const now = deps.now();
    if (
      r.tenantId !== tenantId ||
      r.companyId !== companyId ||
      r.runId !== runId ||
      r.stepIndex !== milestoneIndex ||
      r.planVersion !== planVersion ||
      r.outputSha256 !== milestoneOutputSha256(row.output) ||
      // Another completed result of this position (an older run of it) the runner could pass on must be the same output.
      row.completedOutputs.some((o) => milestoneOutputSha256(o) !== r.outputSha256) ||
      r.verifierId === ownerUserId ||
      r.verifierId === row.agentId ||
      r.issuedAt < row.completedAt.getTime() ||
      r.issuedAt > now ||
      r.expiresAt <= now ||
      r.expiresAt - r.issuedAt > MAX_EVIDENCE_MS
    )
      return null;
    return r;
  } catch {
    return null;
  }
}

const deny = (message: string): MilestoneGateResult => ({ proceed: false, message });

/** Stored definitions in runner order (a missing `order` falls back to the array index). */
export function inRunnerOrder(steps: unknown[]) {
  return (steps as Array<Record<string, unknown> | null>)
    .map((s, idx) => ({ def: s, order: typeof s?.order === "number" ? s.order : idx }))
    .sort((a, b) => a.order - b.order);
}

/**
 * Compares this plan with the run's pin; with `pin`, pins it first. A plan without a gate of either kind is never pinned; once
 * pinned, a removal still compares. Throws when the pin cannot be read.
 */
async function checkPlanPin(
  runId: string,
  tenantId: string,
  stored: ReturnType<typeof inRunnerOrder>,
  deps: Pick<MilestoneGateDeps, "pinnedPlan">,
  pin: boolean,
): Promise<MilestoneGateResult> {
  const plan = milestonePlanSha256(stored.map((s) => s.def ?? null));
  const hasGate = stored.some((s) => isGateStep(s.def?.config));
  const pinned = await deps.pinnedPlan(runId, tenantId, pin && hasGate ? plan : null);
  if (pinned === LATE_PIN || (pinned === null && hasGate)) {
    return deny("This run started before its milestones were recorded; later stages stay closed. Start a new run instead.");
  }
  if (pinned !== null && pinned !== plan) {
    return deny("This pipeline changed while the run was in progress; later stages stay closed. Start a new run instead.");
  }
  return { proceed: true };
}

/**
 * Run start: pins the plan the runner is about to execute, before any step. OFF: reads and writes nothing.
 * Throws when the pin cannot be read: no step ran yet, so the caller lets the queue retry the job.
 */
export async function pinMilestonePlan(
  input: { runId: string; tenantId: string; steps: unknown },
  deps: Pick<MilestoneGateDeps, "pinnedPlan"> = defaultMilestoneDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MilestoneGateResult> {
  if (!isMilestoneEvidenceGateEnabled(env)) return { proceed: true };
  if (!Array.isArray(input.steps)) return deny("Milestone check could not read this pipeline; nothing was run.");
  return checkPlanPin(input.runId, input.tenantId, inRunnerOrder(input.steps), deps, true);
}

/**
 * Why a hierarchical run must not (go on to) delegate, or null. Refused when its plan carries a milestone, and when the
 * run holds a pin: only a sequential plan with milestones is ever pinned, so the pipeline was switched mid-run.
 * Throws when the pin cannot be read (run start: the queue retries; before a delegation: the caller refuses).
 */
export async function hierarchicalMilestoneRefusal(
  input: { runId: string; tenantId: string; steps: unknown },
  deps: Pick<MilestoneGateDeps, "pinnedPlan"> = defaultMilestoneDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (!isMilestoneEvidenceGateEnabled(env)) return null;
  const steps = input.steps ?? [];
  if (!Array.isArray(steps)) return "Milestone check could not read this pipeline; run refused.";
  if (steps.some((s) => isMilestoneStep((s as { config?: unknown } | null)?.config))) {
    return "Milestone evidence cannot be enforced in hierarchical pipelines; run refused.";
  }
  if (steps.some((s) => isApproveBeforeStep((s as { config?: unknown } | null)?.config))) {
    return "A person's approval before a stage cannot be enforced in hierarchical pipelines; run refused.";
  }
  if ((await deps.pinnedPlan(input.runId, input.tenantId, null)) === null) return null;
  return "This pipeline changed while the run was in progress; run refused. Start a new run instead.";
}

export async function requireMilestoneEvidence(
  input: MilestoneGateInput,
  deps: MilestoneGateDeps = defaultMilestoneDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MilestoneGateResult> {
  if (!isMilestoneEvidenceGateEnabled(env)) return { proceed: true };
  if (!Array.isArray(input.steps)) return deny("Milestone check could not read this pipeline; nothing was run.");
  const stored = inRunnerOrder(input.steps);
  const sorted = stored.map(({ def, order }) => ({ name: def?.name, config: def?.config, order }));
  const current = sorted[input.stepIndex];
  // The stored definition decides; a caller's step that does not sit at this position is refused.
  if (!current || current.name !== input.stepName) {
    return deny("Milestone check could not place this step in its pipeline; nothing was run.");
  }
  // The runner pinned the whole plan at run start; any edit since (a milestone removed, moved or swapped for another step
  // at the same position) closes the later stages, so evidence can never attach to another step.
  // Compare only: this re-read plan may not be the one the runner is executing, so a step never creates the pin.
  try {
    const pin = await checkPlanPin(input.runId, input.tenantId, stored, deps, false);
    if (!pin.proceed) return pin;
  } catch {
    return deny("Milestone check could not read this run's plan; nothing was run.");
  }
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    if (s.order >= current.order || !isMilestoneStep(s.config)) continue;
    const label = typeof s.name === "string" ? s.name : `step ${i + 1}`;
    let proof = null;
    try {
      const row = await deps.latestRow(input.runId, i, input.tenantId);
      proof = row && (await readMilestoneEvidence({ ...input, milestoneIndex: i }, row, deps));
    } catch {
      proof = null;
    }
    if (!proof) {
      return {
        proceed: false,
        message: `Milestone "${label}" has no independent evidence for its current result; later stages wait until a separate verifier confirms it.`,
        waiting: true,
        milestone: label,
      };
    }
  }
  return { proceed: true };
}
