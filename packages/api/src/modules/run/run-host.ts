import { prisma } from "../../lib/db";
import { sessionsEnabled } from "../../lib/work-session";
import { assignedRuns, attemptSession, computerLocation, enabled as assignmentsEnabled } from "./execution-assignment";
import { executionHost, type Snapshot as HostSnapshot, serverRuns } from "./execution-host";
import { ownRunStep } from "./own-run-step";
import { scheduledHostEnabled, verifiedHost } from "./scheduled-host";

// MOB-04: where a run is worked on, for the run detail and for the lists of runs. See scheduled-host.md.
type Actor = { tenantId: string; userId: string };
type Snapshot = { id: string; status: string; steps: { id: string; status: string; startedAt: Date | null }[] };
type Session = Parameters<typeof verifiedHost>[2];
type Word = "server" | "computer" | "unknown";

const runningAttempts = (runs: readonly HostSnapshot[]) =>
  runs.flatMap((run) =>
    run.steps.flatMap((s) => (s.status === "RUNNING" && s.startedAt ? [{ runId: run.id, stepId: s.id, attempt: s.startedAt }] : [])),
  );

// OTO-06: with the executor contract on, only an enrolled, live executor counts.
const computerHost = async (actor: Actor, run: Snapshot, session: Session) =>
  (scheduledHostEnabled() ? await verifiedHost(actor, run, session) : await computerLocation(actor, run, session)) ?? {
    executionHost: "unknown",
  };

/** For GET /runs/:id. A server loop counts only while no computer was ever assigned to the running attempt. */
export async function detailHost(actor: Actor, run: Snapshot, session: Session): Promise<{ executionHost?: string }> {
  const host = await executionHost(actor.tenantId, run);
  if (!host.executionHost || !assignmentsEnabled()) return host;
  const computer = await computerHost(actor, run, session);
  if (computer.executionHost === "computer" || host.executionHost !== "server") return computer;
  try {
    return (await assignedRuns(actor.tenantId, runningAttempts([run]))).size ? computer : host;
  } catch {
    return computer;
  }
}

/** For a page of runs: the word for each RUNNING row, or null with the switch off (no query, no Redis).
 * Only the word leaves this function, never the computer, the assignment or the owner. */
export async function listHosts(actor: Actor, rows: readonly { id: string; status: string }[]) {
  if (process.env.RUN_EXECUTION_HOST !== "true") return null;
  const { tenantId, userId } = actor;
  const hosts = new Map<string, { executionHost: Word }>();
  const ids = rows.filter((r) => r.status === "RUNNING").map((r) => r.id);
  for (const id of ids) hosts.set(id, { executionHost: "unknown" });
  if (!ids.length) return hosts;
  try {
    const steps = await prisma.runStep.findMany({
      where: { ...ownRunStep(tenantId), runId: { in: ids }, status: "RUNNING" },
      select: { id: true, runId: true, status: true, startedAt: true, run: { select: { ownerUserId: true } } },
    });
    const runs = ids.map((id) => ({ id, status: "RUNNING", steps: steps.filter((s) => s.runId === id) }));
    const server = await serverRuns(tenantId, runs);
    const assigned = assignmentsEnabled() ? await assignedRuns(tenantId, runningAttempts(runs)) : new Map<string, boolean>();
    const sessions = process.env.RUN_RECEIPT_USAGE === "true" && sessionsEnabled();
    for (const run of runs) {
      if (!assigned.has(run.id)) {
        if (server.has(run.id)) hosts.set(run.id, { executionHost: "server" });
      } else if (sessions && assigned.get(run.id) && run.steps[0].run.ownerUserId === userId) {
        // Only a live lease is looked at closer: the cost follows the computers at work, not the length of the page.
        const { executionHost: word } = await computerHost(actor, run, await attemptSession(actor, run.id));
        if (word === "computer") hosts.set(run.id, { executionHost: word });
      }
    }
  } catch {
    // Unreadable is unknown for what was not proven yet; the list itself still answers.
  }
  return hosts;
}
