import type { Prisma } from "@prisma/client";
import { tenantTx } from "./db";
import { currentTenantId } from "./tenant-context";
import type { LoopBudgetStore, LoopSnapshot } from "../modules/pipeline/loop-budget";

type Transaction = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
type Claim = { tenantId: string; runId: string; companyId: string; runStepId: string; claimStartedAt: Date };

function limit(raw?: string) {
  return raw && /^(0|[1-9][0-9]{0,8})$/.test(raw) ? Number(raw) : null;
}

// The first receipt pins both server ceilings. A worker with different
// configuration cannot silently expand the budget after a restart.
export function runLoopStore(claim: Claim, transaction: Transaction = tenantTx): LoopBudgetStore {
  return {
    async transact(event, decide) {
      const { tenantId, runId, companyId, runStepId, claimStartedAt } = claim;
      const denied: LoopSnapshot = { authorized: false, usage: null, limits: null, prior: null };
      if (!tenantId || currentTenantId() !== tenantId || event.tenantId !== tenantId || event.runId !== runId ||
          !companyId || !runStepId || !Number.isFinite(claimStartedAt?.getTime())) return decide(denied);
      return transaction(async tx => {
        // Serialize the empty-ledger case too. A subsequent READ COMMITTED
        // statement sees the winning receipt after the lock wait.
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT r.id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id
          JOIN companies c ON c.id = p.company_id JOIN run_steps s ON s.run_id = r.id
          JOIN agents a ON a.id = s.agent_id AND a.company_id = c.id
          WHERE r.id = ${runId} AND r.status = 'RUNNING'
            AND c.id = ${companyId} AND c.tenant_id = ${tenantId} AND c.status = 'ACTIVE'
            AND s.id = ${runStepId} AND s.status = 'RUNNING'
            AND s.started_at = (${claimStartedAt}::timestamptz AT TIME ZONE 'UTC')
          FOR UPDATE OF r, s`;
        if (locked.length !== 1) return decide(denied);
        const scope = { tenantId, runId };
        const last = await tx.runLoopReceipt.findFirst({ where: scope, orderBy: { sequence: "desc" } });
        const prior = await tx.runLoopReceipt.findUnique({
          where: { tenantId_runId_eventId: { ...scope, eventId: event.eventId } },
        });
        const maxTurns = limit(process.env.RUN_MAX_TURNS);
        const maxAgentMessages = limit(process.env.RUN_MAX_AGENT_MESSAGES);
        const limits = maxTurns === null || maxAgentMessages === null ||
          (last && (Number(last.maxTurns) !== maxTurns || Number(last.maxAgentMessages) !== maxAgentMessages))
          ? null : { maxTurns, maxAgentMessages };
        const result = decide({
          authorized: true, limits, usage: { turns: Number(last?.turns ?? 0), agentMessages: Number(last?.agentMessages ?? 0) },
          prior: prior && { kind: prior.kind === "turn" ? "turn" : "agent_message", binding: prior.binding },
        });
        if (result.action === "allow") {
          if (!limits || prior) throw new Error("Invalid loop admission");
          await tx.runLoopReceipt.create({ data: {
            ...scope, eventId: event.eventId, binding: event.binding, kind: event.kind,
            ...limits, ...result.usage, sequence: (last?.sequence ?? 0n) + 1n,
          } });
          await tx.activityLog.create({ data: {
            ...scopeForAudit(tenantId, runId), details: { kind: event.kind, ...result.usage },
          } });
        }
        return result;
      });
    },
  };
}

function scopeForAudit(tenantId: string, resourceId: string) {
  return { tenantId, resourceId, actor: "system", resource: "run", action: "run.loop.claim" };
}
