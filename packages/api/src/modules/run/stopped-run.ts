import { prisma } from "../../lib/db";
import { mayWork, type RerunStand } from "./rerun-stand";

/** `UNREADABLE`: the run could not be read, so nobody can say that it still works. */
export type RunStop = "PAUSED" | "CANCELLED" | "FAILED" | "UNREADABLE";

/** Nobody goes on with such a run by itself; one that was paused, or could not be read, may be at work again. */
export const isFinalStop = (stop: RunStop | undefined): stop is "CANCELLED" | "FAILED" => stop === "CANCELLED" || stop === "FAILED";

/**
 * Was this run stopped? Asked right before an action starts, and read from the database each time: the stop may come from any process.
 * The same answer as at a turn boundary (agent/claude.ts): a pause, a cancelled run, a hard stop. Null: the action may start. A run
 * that waits for an approval is not stopped, and neither is one that another step ended as FAILED: its parallel steps finish.
 * `rerun`: a repeated step works on a run that is over, so there the end it was found with says nothing new, and a later one does.
 */
export async function runStop({ tenantId, runId, rerun }: { tenantId: string; runId: string; rerun?: RerunStand }): Promise<RunStop | null> {
  const read = async (): Promise<RunStop | null> => {
    const run = await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true, completedAt: true } });
    if (!run) return "UNREADABLE";
    if (run.status === "PAUSED" || run.status === "CANCELLED") return run.status;
    if (run.status !== "FAILED" || (rerun && mayWork(rerun, run))) return null;
    const { hardStopped } = await import("../governance/engine");
    return await hardStopped(tenantId, runId) ? "FAILED" : null;
  };
  return read().catch(read).catch(() => "UNREADABLE" as const);
}
