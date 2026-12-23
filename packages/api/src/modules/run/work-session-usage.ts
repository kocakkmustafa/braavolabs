import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { readWorkSession } from "../../lib/work-session";
import { projectWorkSession } from "../spend-cap/work-session";
import { readRunRecord } from "./receipt-causes";
import { sessionCoverage, SESSION_COVERAGE_RUN_CAP } from "./receipt-coverage";
import { matchSessionTotals, readSessionLedger } from "./session-totals";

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
          stepId: true, agentId: true, model: true, state: true, actual: true },
        orderBy: { callId: "asc" },
      });
      const view = projectWorkSession(tenantId, runId, membership, runs, rows);
      if (!view) return null;
      // MAL-03: coverage of each listed member run, settled-only. The v1
      // fields keep complete: false; a total is only in `totals` (EK1-04).
      // Any unreadable run, or too many runs, leaves coverage null, never the view.
      const covered = [];
      if (view.jobs.length <= SESSION_COVERAGE_RUN_CAP) {
        for (const job of view.jobs) {
          const own = rows.filter(row => row.runId === job.runId);
          const settledMicros = own.reduce((sum, row) => row.state === "settled" && row.actual !== null ? sum + row.actual : sum, 0n);
          // Step and model detail included, so a lost write behind an equal unheld cost is not covered.
          const { coverage } = await readRunRecord(tx, tenantId, job.runId, { heldCalls: own.length, pending: job.pending, settledMicros }, own);
          if (!coverage) break;
          covered.push({ ...coverage, settledMicros });
        }
      }
      const coverage = covered.length === view.jobs.length ? sessionCoverage(view.closed, covered) : null;
      // EK1-04: a session total only when membership is closed and every run is
      // covered, matched per call against the #731 ledger. The v1 fields above
      // (complete: false, totalMicroUsd: null) are unchanged for older clients.
      const ready = view.closed && !!coverage?.listedRunsCovered && coverage.pending === 0;
      const { holds, runs: states, ledger } = ready ? await readSessionLedger(tx, tenantId, runIds) : { holds: [], runs: [], ledger: null };
      const totals = matchSessionTotals({ closed: view.closed, runIds, coverage, holds, runs: states, ledger });
      return { ...view, coverage, totals };
    }, { isolationLevel: "RepeatableRead" }));
  } catch {
    return null;
  }
}
