import { DEFAULT_GOVERNANCE_CONFIG } from "@ai-company-os/core";
import { evaluateToolLoop } from "../modules/pipeline/loop-budget";
import { transitionRun } from "../modules/run/transition";

import type { Prisma } from "@prisma/client";
import { tenantTx } from "./db";
import { currentTenantId, currentTenantContext, runWithTenant } from "./tenant-context";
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

export function toolScope<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
  const ctx = currentTenantContext();
  if (!ctx || (ctx.kind === "tenant" ? ctx.tenantId !== tenantId : ctx.reason !== "worker:pipeline-runs"))
    return Promise.reject(new Error("Invalid tool context"));
  return runWithTenant(tenantId, work);
}

export type Dispatch = Claim & { agentId: string; eventId: string; tool: string };

async function lockDispatch(tx: Prisma.TransactionClient, d: Dispatch) {
  if (!d.tenantId || currentTenantId() !== d.tenantId || !d.eventId || !d.tool.trim() || d.tool !== d.tool.trim())
    throw new Error("Invalid tool scope");
  const [row] = await tx.$queryRaw<{ status: string }[]>`
    SELECT r.status FROM runs r JOIN pipelines p ON p.id = r.pipeline_id
    JOIN companies c ON c.id = p.company_id JOIN run_steps s ON s.run_id = r.id
    JOIN agents a ON a.id = s.agent_id AND a.company_id = c.id
    WHERE r.id = ${d.runId} AND c.id = ${d.companyId} AND c.tenant_id = ${d.tenantId}
      AND c.status = 'ACTIVE' AND a.id = ${d.agentId} AND s.id = ${d.runStepId}
      AND s.status = 'RUNNING' AND s.started_at = (${d.claimStartedAt}::timestamptz AT TIME ZONE 'UTC')
    FOR UPDATE OF r,s FOR SHARE OF p,c,a`;
  if (!row) throw new Error("Tool attempt unavailable");
  return row.status;
}

function binding(d: Dispatch) {
  const { runStepId: stepId, claimStartedAt: attempt, ...rest } = d;
  return { ...rest, stepId, attempt };
}

export async function currentOwner(tx: Prisma.TransactionClient, tenantId: string, companyId: string) {
  const owners = await tx.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM company_members m JOIN users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id
    WHERE m.company_id=${companyId} AND m.tenant_id=${tenantId} AND m.role='OWNER'
    LIMIT 2 FOR SHARE OF m,u`;
  return owners.length === 1 ? owners[0].id : null;
}

export function checkDispatch(d: Dispatch) {
  return tenantTx(async (tx) => {
    const { tenantId, runId, runStepId: stepId } = d;
    if ((await lockDispatch(tx, d)) !== "RUNNING") return false;
    if (
      await tx.runToolCompletion.findFirst({
        where: { tenantId, runId, OR: [{ reason: "repeated_tool", resumed: false }, { stepId, sequence: null }, { eventId: d.eventId }] },
      })
    )
      throw new Error("Unresolved or duplicate tool dispatch");
    return true;
  });
}

export function beginTool(d: Dispatch) {
  return tenantTx(async (tx) => {
    const { tenantId, runId } = d;
    if (
      (await lockDispatch(tx, d)) !== "RUNNING" ||
      (await tx.runToolCompletion.findFirst({ where: { tenantId, runId, reason: "repeated_tool", resumed: false } }))
    )
      return false;

    await tx.runToolCompletion.create({ data: binding(d) });
    return true;
  });
}

export function finishTool(d: Dispatch, outcome: "success" | "failure", transaction: Transaction = tenantTx) {
  return transaction(async (tx) => {
    const status = await lockDispatch(tx, d);
    const { tenantId, runId, tool } = d;
    const scope = { tenantId, runId };
    const receipt = await tx.runToolCompletion.findFirstOrThrow({ where: binding(d) });
    if (receipt.sequence !== null) {
      if (receipt.outcome !== outcome) throw new Error("Conflicting tool outcome");
      if (receipt.reason && !receipt.resumed) return "pause" as const;
      return status === "RUNNING" ? "duplicate" as const : "drain" as const;
    }
    const owner = await currentOwner(tx, tenantId, d.companyId);

    const last = await tx.runToolCompletion.findFirst({ where: { ...scope, sequence: { not: null } }, orderBy: { sequence: "desc" } });
    const sequence = Number(last?.sequence ?? 0n) + 1;
    // A sibling already in flight can drain after the stop. It gets an ordinal
    // but cannot open a second pause or carry a streak into the next leg.
    const draining = status !== "RUNNING";
    const decision = evaluateToolLoop(
      DEFAULT_GOVERNANCE_CONFIG,
      {
        ...scope,
        sequence: sequence - 1,
        paused: false,
        tool: last?.resumed || !last?.consecutive ? null : last.tool,
        consecutive: last?.resumed ? 0 : Number(last?.consecutive ?? 0n),
      },
      { ...scope, sequence, tool, outcome },
    );
    if (decision.action === "block") throw new Error("Tool completion rejected");
    const pause = !draining && decision.action === "pause";
    await tx.runToolCompletion.update({
      where: { tenantId_runId_eventId: { ...scope, eventId: d.eventId } },
      data: {
        sequence,
        outcome,
        consecutive: draining ? 0 : decision.next.consecutive,
        ...(pause ? { reason: "repeated_tool", owner: owner ?? "", claimed: !owner } : {}),
      },
    });
    if (pause && !(await transitionRun(tx, runId, "PAUSED", { tenantId, onlyIfStatus: ["RUNNING"] })).ok)
      throw new Error("Lost tool pause");
    await tx.activityLog.create({
      data: {
        ...scopeForAudit(tenantId, runId),
        action: pause ? "run.repeated_tool" : "run.tool.completed",
        details: { sequence, outcome },
      },
    });
    return pause ? ("pause" as const) : draining ? ("drain" as const) : ("continue" as const);
  });
}
