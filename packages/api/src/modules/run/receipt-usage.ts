import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { jobCostByAgent } from "../spend-cap/report";

// An authorized run is not evidence of session membership. Report only the
// immutable provider receipts, never a session total or an estimate.
export async function readReceiptUsage(tenantId: string, runId: string) {
  const base = { version: "run-receipts.v1", runId, session: null, operation: "replace" } as const;
  const unknown = { ...base, status: "unknown", revision: null, settled: null } as const;
  try {
    return await runWithTenant(tenantId, () => tenantTx(async tx => {
      const run = await tx.run.findFirst({
        where: { id: runId, pipeline: { company: { tenantId } } },
        select: { tenantId: true, workspaceId: true, pipelineId: true, pipeline: { select: { companyId: true } } },
      });
      if (!run || (run.tenantId !== null && run.tenantId !== tenantId) ||
          (run.workspaceId !== null && run.workspaceId !== run.pipeline.companyId)) return unknown;
      // The DB primary key is (tenantId, callId). Do not join the latest
      // step claim: previous attempts and late settlements survive takeover.
      const rows = await tx.spendHold.findMany({
        where: { tenantId, runId },
        select: { tenantId: true, runId: true, companyId: true, projectId: true, callId: true,
          agentId: true, model: true, state: true, actual: true },
        orderBy: { callId: "asc" },
      });
      if (!rows.length) return unknown;
      const charges = [];
      let pending = 0;
      let cancelled = 0;
      let posted = 0n;
      for (const row of rows) {
        if (row.companyId !== run.pipeline.companyId || row.projectId !== run.pipelineId ||
            row.tenantId !== tenantId || row.runId !== runId) return unknown;
        if (row.state === "open" && row.actual === null) pending++;
        else if (row.state === "cancelled" && row.actual === null) cancelled++;
        else if (row.state === "settled" && row.actual !== null) {
          posted += row.actual;
          charges.push({ ...row, actual: row.actual });
        } else return unknown;
      }
      const settled = charges.length ? jobCostByAgent({ tenantId, runId }, posted, charges) : null;
      if (settled && settled.status !== "matched") return unknown;
      // DB triggers prohibit deletion, reopening and edits after closure.
      // One revision per insert and one per close, including zero-cost calls.
      const revision = rows.length + cancelled + charges.length;
      return { ...base, status: "partial", revision, pending, cancelled, settled } as const;
    }, { isolationLevel: "RepeatableRead" }));
  } catch {
    return unknown;
  }
}
