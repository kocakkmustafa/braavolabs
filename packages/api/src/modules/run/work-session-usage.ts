import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { readWorkSession } from "../../lib/work-session";
import { projectWorkSession } from "../spend-cap/work-session";
import { readRunCoverage, sessionCoverage, SESSION_COVERAGE_RUN_CAP } from "./receipt-coverage";

// Every refresh, including Redis callbacks, resolves the authenticated
// actor again. Never trust a session id or membership list from the client.
export async function readWorkSessionUsage(actor: { tenantId: string; userId: string }, runId: string) {
  const { tenantId, userId } = actor;
  if (!tenantId || !userId || !runId) return null;
  try {
    return await runWithTenant(tenantId, () => tenantTx(async tx => {
      const membership = await readWorkSession(tx, { tenantId, userId }, runId);
      if (!membership) return null;
      const { companyId, runIds } = membership;
      const runs = await tx.run.findMany({
        where: { id: { in: runIds }, tenantId, workspaceId: companyId, ownerUserId: userId,
          pipeline: { companyId, company: { tenantId } } },
        select: { id: true, pipelineId: true }, orderBy: { id: "asc" },
      });
      const rows = await tx.spendHold.findMany({
        where: { tenantId, runId: { in: runIds } },
        select: { runId: true, tenantId: true, companyId: true, projectId: true, callId: true,
          agentId: true, model: true, state: true, actual: true },
        orderBy: { callId: "asc" },
      });
      const view = projectWorkSession(tenantId, runId, membership, runs, rows);
      if (!view) return null;
      // MAL-03: coverage of each listed member run, settled-only. Membership
      // itself stays unproven (complete: false), so this never becomes a total.
      // Any unreadable run, or too many runs, leaves coverage null, never the view.
      const covered = [];
      if (view.jobs.length <= SESSION_COVERAGE_RUN_CAP) {
        for (const job of view.jobs) {
          const own = rows.filter(row => row.runId === job.runId);
          const settledMicros = own.reduce((sum, row) => row.state === "settled" && row.actual !== null ? sum + row.actual : sum, 0n);
          const coverage = await readRunCoverage(tx, tenantId, job.runId, { heldCalls: own.length, pending: job.pending, settledMicros });
          if (!coverage) break;
          covered.push({ ...coverage, settledMicros });
        }
      }
      return { ...view, coverage: covered.length === view.jobs.length ? sessionCoverage(view.closed, covered) : null };
    }, { isolationLevel: "RepeatableRead" }));
  } catch {
    return null;
  }
}
