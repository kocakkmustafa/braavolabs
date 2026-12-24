import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { receiptSubtotal } from "../spend-cap/work-session";
import { readRunRecord } from "./receipt-causes";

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
          stepId: true, agentId: true, model: true, state: true, actual: true },
        orderBy: { callId: "asc" },
      });
      if (!rows.length) return unknown;
      if (rows.some(row => row.companyId !== run.pipeline.companyId || row.projectId !== run.pipelineId ||
          row.tenantId !== tenantId || row.runId !== runId)) return unknown;
      const subtotal = receiptSubtotal(tenantId, runId, rows);
      if (!subtotal) return unknown;
      const { pending, cancelled, settled } = subtotal;
      // The event and hold commit together. Reconcile by call, not just by
      // total: two wrong postings can offset one another.
      const ledger = await tx.activityLog.findMany({
        where: { tenantId, resource: "run", resourceId: runId, actor: "system",
          action: { in: ["model.spend", "model.receipt.tokens"] } },
        select: { action: true, details: true },
      });
      const charges = new Map(rows.filter(row => row.state === "settled").map(row => [row.callId, row]));
      const posted = new Set<string>();
      const counted = new Set<string>();
      let inputTokens = 0;
      let outputTokens = 0;
      let validTokens = true;
      for (const { action, details } of ledger) {
        const entry = details as Record<string, unknown> | null;
        const id = entry?.callId;
        const charge = typeof id === "string" ? charges.get(id) : undefined;
        if (action === "model.spend") {
          if (!charge || posted.has(charge.callId) || entry?.runStepId !== charge.stepId ||
              entry.actualMicros !== charge.actual?.toString()) return unknown;
          posted.add(charge.callId);
          continue;
        }
        const input = entry?.inputTokens;
        const output = entry?.outputTokens;
        if (!charge || counted.has(charge.callId) || entry?.runStepId !== charge.stepId ||
            typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 ||
            typeof output !== "number" || !Number.isSafeInteger(output) || output < 0) {
          validTokens = false;
          continue;
        }
        counted.add(charge.callId);
        inputTokens += input;
        outputTokens += output;
      }
      if (posted.size !== charges.size) return unknown;
      // Optional token counts cover settled calls only, never a whole run.
      const tokens = validTokens && counted.size === charges.size &&
        Number.isSafeInteger(inputTokens) && Number.isSafeInteger(outputTokens)
        ? { inputTokens, outputTokens } : null;
      // MAL-03: what the receipts do not cover (unpriced calls, paid tools,
      // recorded cost outside holds). Unreadable coverage is null; the
      // receipts themselves stay shown. It is read at this revision only.
      const settledMicros = rows.reduce((sum, row) => row.state === "settled" && row.actual !== null ? sum + row.actual : sum, 0n);
      // GOZ-04: the same receipts matched step by step against recorded cost,
      // and model by model; `causes` tells expected cost from a recording gap.
      const { coverage, match, causes } = await readRunRecord(tx, tenantId, runId,
        { heldCalls: rows.length, pending, settledMicros }, rows);
      // DB triggers prohibit deletion, reopening and edits after closure.
      // One revision per insert and one per close, including zero-cost calls.
      // Clients check this formula; coverage, match and causes never change it.
      const revision = rows.length * 2 - pending;
      return { ...base, status: "partial", revision, pending, cancelled,
        settled: settled ? { ...settled, tokens } : null, coverage, match, causes } as const;
    }, { isolationLevel: "RepeatableRead" }));
  } catch {
    return unknown;
  }
}
