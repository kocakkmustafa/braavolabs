import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { writeLifecycle } from "../run/write-lifecycle";
import { isMilestoneEvidenceGateEnabled } from "./milestone-evidence";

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
