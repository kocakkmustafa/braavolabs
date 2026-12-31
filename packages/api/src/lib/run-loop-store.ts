import { DEFAULT_GOVERNANCE_CONFIG } from "@ai-company-os/core";
import { evaluateToolLoop } from "../modules/pipeline/loop-budget";
import { transitionRun } from "../modules/run/transition";

import type { Prisma } from "@prisma/client";
import { mayWork, type RerunStand } from "../modules/run/rerun-stand";
import { tenantTx } from "./db";
import { currentTenantId, currentTenantContext, runWithTenant } from "./tenant-context";
import type { LoopBudgetStore, LoopSnapshot } from "../modules/pipeline/loop-budget";

type Transaction = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
type Claim = { tenantId: string; runId: string; companyId: string; runStepId: string; claimStartedAt: Date; rerun?: RerunStand };

function limit(raw?: string) {
  return raw && /^(0|[1-9][0-9]{0,8})$/.test(raw) ? Number(raw) : null;
}

// The first receipt pins both server ceilings. A worker with different
// configuration cannot silently expand the budget after a restart.
export function runLoopStore(claim: Claim, transaction: Transaction = tenantTx): LoopBudgetStore {
  return {
    async transact(event, decide) {
      const { tenantId, runId, companyId, runStepId, claimStartedAt, rerun } = claim;
      const denied: LoopSnapshot = { authorized: false, usage: null, limits: null, prior: null };
      if (!tenantId || currentTenantId() !== tenantId || event.tenantId !== tenantId || event.runId !== runId ||
          !companyId || !runStepId || !Number.isFinite(claimStartedAt?.getTime())) return decide(denied);
      return transaction(async tx => {
        // Serialize the empty-ledger case too. A subsequent READ COMMITTED
        // statement sees the winning receipt after the lock wait.
        const locked = await tx.$queryRaw<{ status: string; completed_at: Date | null }[]>`
          SELECT r.status::text AS status, r.completed_at FROM runs r JOIN pipelines p ON p.id = r.pipeline_id
          JOIN companies c ON c.id = p.company_id JOIN run_steps s ON s.run_id = r.id
          JOIN agents a ON a.id = s.agent_id AND a.company_id = c.id
          WHERE r.id = ${runId}
            AND c.id = ${companyId} AND c.tenant_id = ${tenantId} AND c.status = 'ACTIVE'
            AND s.id = ${runStepId} AND s.status = 'RUNNING'
            AND s.started_at = (${claimStartedAt}::timestamptz AT TIME ZONE 'UTC')
          FOR UPDATE OF r, s`;
        if (locked.length !== 1 || !mayWork(rerun, { status: locked[0].status, completedAt: locked[0].completed_at })) return decide(denied);
        const scope = { tenantId, runId };
        const last = await tx.runLoopReceipt.findFirst({ where: scope, orderBy: { sequence: "desc" } });
        const prior = await tx.runLoopReceipt.findUnique({
          where: { tenantId_runId_eventId: { ...scope, eventId: event.eventId } },
        });
        const maxTurns = limit(process.env.RUN_MAX_TURNS);
        const maxAgentMessages = limit(process.env.RUN_MAX_AGENT_MESSAGES);
        const set = maxTurns === null || maxAgentMessages === null ? null : { maxTurns, maxAgentMessages };
        const changed = !!set && !!last && (Number(last.maxTurns) !== set.maxTurns || Number(last.maxAgentMessages) !== set.maxAgentMessages);
        const limits = changed ? null : set;
        let result = decide({
          authorized: true, limits, usage: { turns: Number(last?.turns ?? 0), agentMessages: Number(last?.agentMessages ?? 0) },
          prior: prior && { kind: prior.kind === "turn" ? "turn" : "agent_message", binding: prior.binding },
        });
        // Not going on is the same as before; the person reads which of the two it is, and that a new run helps.
        if (changed && result.action === "stop" && result.reason === "unknown") result = { version: result.version, action: "stop", reason: "limitsChanged" };
        // A rerun sends no message of its own to count, but a run that used up its messages is over for a rerun as well.
        if (result.action === "allow" && rerun && limits && last && last.agentMessages > 0 && Number(last.agentMessages) >= limits.maxAgentMessages) {
          result = { version: result.version, action: "stop", reason: "agentMessages" };
        }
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

/** Locks the run and the step of the call: may it work now? */
async function lockDispatch(tx: Prisma.TransactionClient, d: Dispatch) {
  if (!d.tenantId || currentTenantId() !== d.tenantId || !d.eventId || !d.tool.trim() || d.tool !== d.tool.trim())
    throw new Error("Invalid tool scope");
  const [row] = await tx.$queryRaw<{ status: string; completed_at: Date | null }[]>`
    SELECT r.status::text AS status, r.completed_at FROM runs r JOIN pipelines p ON p.id = r.pipeline_id
    JOIN companies c ON c.id = p.company_id JOIN run_steps s ON s.run_id = r.id
    JOIN agents a ON a.id = s.agent_id AND a.company_id = c.id
    WHERE r.id = ${d.runId} AND c.id = ${d.companyId} AND c.tenant_id = ${d.tenantId}
      AND c.status = 'ACTIVE' AND a.id = ${d.agentId} AND s.id = ${d.runStepId}
      AND s.status = 'RUNNING' AND s.started_at = (${d.claimStartedAt}::timestamptz AT TIME ZONE 'UTC')
    FOR UPDATE OF r,s FOR SHARE OF p,c,a`;
  if (!row) throw new Error("Tool attempt unavailable");
  return mayWork(d.rerun, { status: row.status, completedAt: row.completed_at });
}

function binding(d: Dispatch) {
  const { runStepId: stepId, claimStartedAt: attempt, rerun: _stand, ...rest } = d;
  return { ...rest, stepId, attempt };
}

/** Everybody who owns the company now: a paused run is told to each of them. */
export async function currentOwners(tx: Prisma.TransactionClient, tenantId: string, companyId: string) {
  const owners = await tx.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM company_members m JOIN users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id
    WHERE m.company_id=${companyId} AND m.tenant_id=${tenantId} AND m.role='OWNER'
    ORDER BY u.id FOR SHARE OF m,u`;
  return owners.map((owner) => owner.id);
}

export async function currentOwner(tx: Prisma.TransactionClient, tenantId: string, companyId: string) {
  const owners = await currentOwners(tx, tenantId, companyId);
  return owners.length === 1 ? owners[0] : null;
}

export function checkDispatch(d: Dispatch) {
  return tenantTx(async (tx) => {
    const { tenantId, runId, runStepId: stepId } = d;
    if (!(await lockDispatch(tx, d))) return false;
    if (
      await tx.runToolCompletion.findFirst({
        // A stop of the run before it ended does not bind a rerun: a person asked for this one, and it has a limit of its own.
        // A delegation that a dead worker left open is taken up again on the same manager row (pipeline/hierarchical.ts); any other
        // tool cut off there has an outcome nobody knows.
        where: { tenantId, runId, OR: [...(d.rerun ? [] : [{ reason: "repeated_tool", resumed: false }]),
          { stepId, sequence: null, NOT: { tool: "delegate", attempt: { lt: d.claimStartedAt } } }, { eventId: d.eventId }] },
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
      !(await lockDispatch(tx, d)) ||
      (!d.rerun && await tx.runToolCompletion.findFirst({ where: { tenantId, runId, reason: "repeated_tool", resumed: false } }))
    )
      return false;

    await tx.runToolCompletion.create({ data: binding(d) });
    return true;
  });
}

export function finishTool(d: Dispatch, outcome: "success" | "failure", transaction: Transaction = tenantTx) {
  return transaction(async (tx) => {
    const works = await lockDispatch(tx, d);
    const { tenantId, runId, tool } = d;
    const scope = { tenantId, runId };
    const receipt = await tx.runToolCompletion.findFirstOrThrow({ where: binding(d) });
    if (receipt.sequence !== null) {
      if (receipt.outcome !== outcome) throw new Error("Conflicting tool outcome");
      if (receipt.reason && d.rerun) return "limit" as const;
      if (receipt.reason && !receipt.resumed) return "pause" as const;
      return works ? "duplicate" as const : "drain" as const;
    }
    const owners = await currentOwners(tx, tenantId, d.companyId);

    const last = await tx.runToolCompletion.findFirst({ where: { ...scope, sequence: { not: null } }, orderBy: { sequence: "desc" } });
    const sequence = Number(last?.sequence ?? 0n) + 1;
    // A sibling already in flight can drain after the stop. It gets an ordinal
    // but cannot open a second pause or carry a streak into the next leg.
    const draining = !works;
    // A rerun is work of its own: it does not begin with the streak of the attempt before it.
    const fresh = !last?.consecutive || last.resumed || (!!d.rerun && last.stepId !== d.runStepId);
    const decision = evaluateToolLoop(
      DEFAULT_GOVERNANCE_CONFIG,
      {
        ...scope,
        sequence: sequence - 1,
        paused: false,
        tool: fresh ? null : last!.tool,
        consecutive: fresh ? 0 : Number(last!.consecutive),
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
        // The run of a rerun is over and cannot wait for anyone: the step ends, the person who asked reads why, and nothing stays
        // open that would hold up the next rerun or a retry of the run.
        ...(pause ? d.rerun ? { reason: "repeated_tool", owner: "", claimed: true, resumed: true }
          : { reason: "repeated_tool", owner: owners.join(","), claimed: !owners.length } : {}),
      },
    });
    if (pause && !d.rerun && !(await transitionRun(tx, runId, "PAUSED", { tenantId, onlyIfStatus: ["RUNNING"] })).ok)
      throw new Error("Lost tool pause");
    await tx.activityLog.create({
      data: {
        ...scopeForAudit(tenantId, runId),
        action: pause ? "run.repeated_tool" : "run.tool.completed",
        details: { sequence, outcome },
      },
    });
    return pause ? d.rerun ? ("limit" as const) : ("pause" as const) : draining ? ("drain" as const) : ("continue" as const);
  });
}
