import { prisma } from "../../lib/db";
import { writeLifecycle } from "../run/write-lifecycle";

/**
 * AJS-09 (MILESTONE_EVIDENCE_GATE): the run waits for the independent record instead of failing. RUNNING becomes PAUSED;
 * a run that a step beside this one parked, or that was stopped or paused meanwhile, stays as it is.
 * false: the run is still RUNNING after all, so the caller fails the step instead of leaving a run nobody works on.
 */
export async function parkForMilestone(runId: string, tenantId: string): Promise<boolean> {
  if (await writeLifecycle(runId, tenantId, "PAUSED", {}, { onlyIfStatus: ["RUNNING"] })) return true;
  const now = await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
  return !!now && now.status !== "RUNNING";
}
