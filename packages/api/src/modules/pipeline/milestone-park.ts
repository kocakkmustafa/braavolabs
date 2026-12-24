import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { writeLifecycle } from "../run/write-lifecycle";
import type { StepExecutionResult } from "./executor";
import { isMilestoneEvidenceGateEnabled, requireMilestoneEvidence, type MilestoneGateInput } from "./milestone-evidence";

/**
 * AJS-09 (MILESTONE_EVIDENCE_GATE): the run waits for the independent record instead of failing. RUNNING becomes PAUSED;
 * a run that a step beside this one parked, or that was stopped or paused meanwhile, stays as it is.
 * Returns the status the run has now. RUNNING (or null, no such run): nothing was parked, so the caller fails the step
 * instead of leaving a run nobody works on.
 */
export async function parkForMilestone(runId: string, tenantId: string): Promise<string | null> {
  if (await writeLifecycle(runId, tenantId, "PAUSED", {}, { onlyIfStatus: ["RUNNING"] })) return "PAUSED";
  const now = await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
  return now?.status ?? null;
}

/**
 * The milestone check of one step and what its answer does to the run. Null: the stage is open. The runner asks it before a
 * person is asked to approve the stage, the executor before every step.
 */
export async function holdForMilestone(input: MilestoneGateInput, stepLabel: string, rerun: boolean): Promise<StepExecutionResult | null> {
  const { runId, tenantId, stepIndex } = input;
  const milestone = await requireMilestoneEvidence(input);
  if (milestone.proceed) return null;
  // Only the record is missing: the run waits as PAUSED and /resume asks again (milestone-evidence.md). A rerun of one
  // step has no run to park and is refused as before.
  const status = milestone.waiting && !rerun ? await parkForMilestone(runId, tenantId) : null;
  const parked = status === "PAUSED";
  await prisma.activityLog.create({ data: {
    tenantId, actor: "system", action: "run.milestone_evidence_missing", resource: "run", resourceId: runId,
    details: { stepIndex, stepName: stepLabel, ...(parked ? { parked: true, ...(milestone.milestone ? { milestone: milestone.milestone } : {}) } : {}) },
  } }).catch((logErr) => logger.warn({ runId, stepIndex, err: logErr }, "milestone gate activity log failed (non-fatal)"));
  const held = { stepId: "", reasoning: milestone.message, output: null, costUsd: 0, toolCallIds: [] };
  // The runner leaves an INTERRUPTED step without finalizing the run, as for a waiting approval.
  if (parked) return { ...held, status: "INTERRUPTED", waitReason: milestone.message };
  // Stopped, or waiting for an approval of a step beside this one: that state stands and gives its own reason.
  if (status !== null && status !== "RUNNING") return { ...held, status: "INTERRUPTED" };
  return { ...held, status: "FAILED" };
}

/** The milestone a paused run waits for, for the people who look at it. Switch OFF, or paused for another reason: null. */
export async function milestoneWaitedFor(run: { id: string; status: string }, tenantId: string): Promise<{ kind: "milestone"; name: string | null } | null> {
  if (!isMilestoneEvidenceGateEnabled() || run.status !== "PAUSED") return null;
  const last = await prisma.activityLog.findFirst({
    where: { tenantId, resource: "run", resourceId: run.id, action: { in: ["run.milestone_evidence_missing", "run.pause", "run.resume", "run.retry"] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { action: true, details: true },
  });
  const d = last?.details as { parked?: unknown; milestone?: unknown } | null | undefined;
  if (last?.action !== "run.milestone_evidence_missing" || d?.parked !== true) return null;
  return { kind: "milestone", name: typeof d.milestone === "string" ? d.milestone : null };
}

/**
 * The paused run of this pipeline that waited for a milestone record, if any. A schedule must not start (and pay for) the
 * first stage again on every tick while a run waits, exactly as for a run that waits for an approval. Switch OFF: null, no query.
 */
export async function waitingForMilestone(db: Prisma.TransactionClient | typeof prisma, tenantId: string, pipelineId: string): Promise<string | null> {
  if (!isMilestoneEvidenceGateEnabled()) return null;
  const paused = await db.run.findMany({ where: { pipelineId, tenantId, status: "PAUSED" }, select: { id: true } });
  if (paused.length === 0) return null;
  const row = await db.activityLog.findFirst({
    where: { tenantId, resource: "run", resourceId: { in: paused.map((r) => r.id) }, action: "run.milestone_evidence_missing",
      details: { path: ["parked"], equals: true } },
    select: { resourceId: true },
  });
  return row?.resourceId ?? null;
}
