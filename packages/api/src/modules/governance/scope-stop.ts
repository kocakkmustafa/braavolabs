/**
 * BRA-230 / ONY-05 — global Stop and individual agent locks, distinct from the single-run Stop.
 *
 * Single-run Stop (`POST /runs/:id/stop`) cancels ONE run and leaves nothing behind: the next run of the
 * same pipeline, company or agent starts normally. A scope stop is a LATCH:
 *   - global Stop, tenant scope: every run of the tenant;
 *   - global Stop, company scope: every run of one company;
 *   - agent lock: every run that could reach one agent.
 * Engaging it (1) appends an engage row, then (2) cancels every stoppable run in scope (fan-out, one
 * transaction per run, same approval -> run lock order as /runs/:id/stop), and (3) while it is engaged,
 * runGovernanceChecks refuses every run in scope before each order group and before each hierarchical
 * delegation, the loops themselves ask before every model turn and tool call (sequential, hierarchical and step rerun),
 * scheduled ticks before they start and the computer executor before every claim, dispatch and release, so a run started,
 * resumed or approved after the fan-out halts at its next check.
 *
 * State is an append-only ledger in activity_log (the same pattern as governance.hard_stop and the
 * paid-spend record): an engage row is active until a release row names its id. No ordering between
 * rows is needed, so concurrent engages and releases never race: a release releases exactly the engage
 * rows it saw, and an engage that commits concurrently stays active (fails closed).
 *
 * OFF unless GOVERNANCE_SCOPE_STOP === "true": routes answer 404 and the governance check is skipped.
 */
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { accountClosureEnabled, closureOfWork } from "../../lib/account-closure";
import { endQuestions } from "../approval/open-gate";
import { transitionRun } from "../run/transition";

export function scopeStopEnabled(): boolean {
  return process.env.GOVERNANCE_SCOPE_STOP === "true";
}

/** Work must ask the gate below: a scope stop or a closed account can refuse it. */
export function stopGateEnabled(): boolean {
  return scopeStopEnabled() || accountClosureEnabled();
}

export type StopScope =
  | { kind: "tenant" }
  | { kind: "company"; companyId: string }
  | { kind: "agent"; agentId: string };

export const ENGAGE_ACTIONS = ["governance.global_stop", "governance.agent_lock"] as const;
export const RELEASE_ACTIONS = ["governance.global_resume", "governance.agent_unlock"] as const;
const LEDGER_ACTIONS = [...ENGAGE_ACTIONS, ...RELEASE_ACTIONS];

type Key = { resource: "tenant" | "company" | "agent"; resourceId: string };

export function scopeKey(tenantId: string, scope: StopScope): Key {
  if (scope.kind === "tenant") return { resource: "tenant", resourceId: tenantId };
  if (scope.kind === "company") return { resource: "company", resourceId: scope.companyId };
  return { resource: "agent", resourceId: scope.agentId };
}

const engageAction = (k: Key) => (k.resource === "agent" ? "governance.agent_lock" : "governance.global_stop");
const releaseAction = (k: Key) => (k.resource === "agent" ? "governance.agent_unlock" : "governance.global_resume");

export interface Latch {
  id: string;
  resource: Key["resource"];
  resourceId: string;
  actor: string;
  reason: string | null;
  createdAt: Date;
}

type LedgerRow = { id: string; action: string; resource: string; resourceId: string | null; actor: string; details: unknown; createdAt: Date };
type LedgerReader = { activityLog: { findMany(args: Prisma.ActivityLogFindManyArgs): Promise<LedgerRow[]> } };

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Pure: engage rows not named by any release row of the SAME key. */
export function activeFromLedger(rows: LedgerRow[]): Latch[] {
  const released = new Set<string>();
  for (const r of rows) {
    if (!(RELEASE_ACTIONS as readonly string[]).includes(r.action) || !r.resourceId) continue;
    if (r.resource !== "tenant" && r.resource !== "company" && r.resource !== "agent") continue;
    // A release row must carry the action that belongs to its resource (an agent unlock never ends a global stop).
    if (releaseAction({ resource: r.resource, resourceId: r.resourceId }) !== r.action) continue;
    const ids = asRecord(r.details).releases;
    if (!Array.isArray(ids)) continue;
    for (const id of ids) if (typeof id === "string") released.add(`${r.resource}:${r.resourceId}:${id}`);
  }
  const out: Latch[] = [];
  for (const r of rows) {
    if (!(ENGAGE_ACTIONS as readonly string[]).includes(r.action) || !r.resourceId) continue;
    if (r.resource !== "tenant" && r.resource !== "company" && r.resource !== "agent") continue;
    // An engage row must carry the action that belongs to its resource; anything else is not a latch.
    if (engageAction({ resource: r.resource, resourceId: r.resourceId }) !== r.action) continue;
    if (released.has(`${r.resource}:${r.resourceId}:${r.id}`)) continue;
    const reason = asRecord(r.details).reason;
    out.push({ id: r.id, resource: r.resource, resourceId: r.resourceId, actor: r.actor, reason: typeof reason === "string" ? reason : null, createdAt: r.createdAt });
  }
  return out;
}

/** Active latches of the tenant, optionally narrowed to some keys. Tenant-bound read. */
export async function readActiveLatches(db: LedgerReader, tenantId: string, keys?: Key[]): Promise<Latch[]> {
  const rows = await db.activityLog.findMany({
    where: {
      tenantId,
      action: { in: LEDGER_ACTIONS },
      ...(keys ? { OR: keys.map((k) => ({ resource: k.resource, resourceId: k.resourceId })) } : {}),
    },
    select: { id: true, action: true, resource: true, resourceId: true, actor: true, details: true, createdAt: true },
    // Oldest first: a Stop pressed twice keeps naming the same latch, and the push goes out once per latch.
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return activeFromLedger(rows);
}

type AgentLike = { id: string; name: string; role: string };
type RunLike = {
  ownerUserId?: string | null;
  steps: Array<{ agentId: string | null }>;
  pipeline: { pipelineType: string; managerAgentId: string | null; steps: unknown };
};

/**
 * Could this run reach this agent? A SUPERSET of the executor's step matcher (exact role/name, case-insensitive
 * name, loose prefix/contains), so a lock never misses a binding the executor would make. A HIERARCHICAL
 * manager may delegate to any agent of the company, so every company agent counts as reachable there.
 */
export function runCanReachAgent(run: RunLike, agent: AgentLike): boolean {
  if (run.pipeline.pipelineType === "HIERARCHICAL") return true;
  if (run.pipeline.managerAgentId === agent.id) return true;
  if (run.steps.some((s) => s.agentId === agent.id)) return true;
  const defs = Array.isArray(run.pipeline.steps) ? run.pipeline.steps : [];
  const name = agent.name.toLowerCase();
  const role = agent.role.toLowerCase();
  return defs.some((d) => {
    const want = asRecord(d).agentRole;
    if (typeof want !== "string" || !want) return false;
    const w = want.toLowerCase();
    return agent.role === want || agent.name === want || name === w || role.startsWith(w) || w.includes(name);
  });
}

export interface ScopeCheck {
  allowed: boolean;
  latch?: Pick<Latch, "id" | "resourceId"> & { resource: Latch["resource"] | "account" };
  reason?: string;
}

/** Read by the whole team, so it does not say that an account was closed: closing has one reason only. */
export const CLOSED_ACCOUNT_STOP = "This work was stopped by support";
export const STOP_UNREADABLE = "Stop state could not be read";

/** One dropped connection must not end a run for good; a second failure in a row refuses it. */
export async function retryOnce<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    return read();
  }
}

/**
 * Governance gate. Fails closed: an unreadable ledger refuses the run. Reads only this tenant's rows and
 * only agents of the run's own company.
 */
export async function checkScopeLatch(run: RunLike, tenantId: string, companyId: string): Promise<ScopeCheck> {
  if (!stopGateEnabled()) return { allowed: true };
  try {
    return await retryOnce(async () => {
      const closure = await closureOfWork(tenantId, run.ownerUserId);
      if (closure) return { allowed: false, latch: { id: closure, resource: "tenant", resourceId: tenantId }, reason: CLOSED_ACCOUNT_STOP };
      return scopeStopEnabled() ? readScopeLatch(run, tenantId, companyId) : { allowed: true };
    });
  } catch (err) {
    logger.error({ err, tenantId, companyId }, "scope stop ledger unreadable; refusing run");
    return { allowed: false, reason: STOP_UNREADABLE };
  }
}

async function readScopeLatch(run: RunLike, tenantId: string, companyId: string): Promise<ScopeCheck> {
  // Only the keys that can concern this run: the tenant, its company and that company's agents.
  const agents = await prisma.agent.findMany({
    where: { companyId, company: { tenantId } },
    select: { id: true, name: true, role: true },
  });
  const latches = await readActiveLatches(prisma, tenantId, [
    { resource: "tenant", resourceId: tenantId },
    { resource: "company", resourceId: companyId },
    ...agents.map((a) => ({ resource: "agent" as const, resourceId: a.id })),
  ]);
  const global = latches.find((l) => l.resource === "tenant" && l.resourceId === tenantId)
    ?? latches.find((l) => l.resource === "company" && l.resourceId === companyId);
  if (global) return { allowed: false, latch: global, reason: `Global stop is engaged (${global.resource})` };
  const agentLatches = latches.filter((l) => l.resource === "agent");
  if (!agentLatches.length) return { allowed: true };
  for (const agent of agents) {
    const latch = agentLatches.find((l) => l.resourceId === agent.id);
    if (latch && runCanReachAgent(run, agent)) {
      return { allowed: false, latch, reason: `Agent "${agent.name}" is locked` };
    }
  }
  return { allowed: true };
}

/**
 * ONY-05 b: the same gate for a pipeline that has no run yet (scheduled tick), so a stop creates no run that would only
 * be refused and counted as a scheduled failure. Fails closed like checkScopeLatch.
 */
export async function checkScopeLatchForPipeline(pipelineId: string, tenantId: string): Promise<ScopeCheck> {
  if (!stopGateEnabled()) return { allowed: true };
  try {
    const pipeline = await retryOnce(() => prisma.pipeline.findFirst({
      where: { id: pipelineId, company: { tenantId } },
      select: { companyId: true, pipelineType: true, managerAgentId: true, steps: true },
    }));
    if (!pipeline) return { allowed: false, reason: "Pipeline not found" };
    return await checkScopeLatch({ steps: [], pipeline }, tenantId, pipeline.companyId);
  } catch (err) {
    logger.error({ err, tenantId, pipelineId }, "scope stop pipeline unreadable; refusing tick");
    return { allowed: false, reason: STOP_UNREADABLE };
  }
}

type Actor = { tenantId: string; userId: string };

/** Resolves the scope target inside the actor's tenant and company membership; null = not found. */
export async function resolveScope(actor: Actor, scope: StopScope): Promise<{ companyId: string | null } | null> {
  const member = { tenantId: actor.tenantId, members: { some: { tenantId: actor.tenantId, userId: actor.userId } } };
  if (scope.kind === "tenant") return { companyId: null };
  if (scope.kind === "company") {
    const c = await prisma.company.findFirst({ where: { id: scope.companyId, ...member }, select: { id: true } });
    return c ? { companyId: c.id } : null;
  }
  const a = await prisma.agent.findFirst({ where: { id: scope.agentId, company: member }, select: { companyId: true } });
  return a ? { companyId: a.companyId } : null;
}

export const STOPPABLE = ["RUNNING", "PAUSED", "WAITING_APPROVAL", "PENDING"] as const;
type Stoppable = (typeof STOPPABLE)[number];

/** Runs in scope that are still stoppable, tenant-bound. */
export async function runsInScope(tenantId: string, scope: StopScope, companyId: string | null): Promise<string[]> {
  const where: Prisma.RunWhereInput = {
    status: { in: [...STOPPABLE] },
    pipeline: { company: { tenantId, ...(companyId ? { id: companyId } : {}) } },
  };
  if (scope.kind !== "agent") {
    const rows = await prisma.run.findMany({ where, select: { id: true }, orderBy: { id: "asc" } });
    return rows.map((r) => r.id);
  }
  const agent = await prisma.agent.findFirst({
    where: { id: scope.agentId, company: { tenantId } },
    select: { id: true, name: true, role: true },
  });
  if (!agent) return [];
  const rows = await prisma.run.findMany({
    where,
    select: { id: true, steps: { select: { agentId: true } }, pipeline: { select: { pipelineType: true, managerAgentId: true, steps: true } } },
    orderBy: { id: "asc" },
  });
  return rows.filter((r) => runCanReachAgent(r, agent)).map((r) => r.id);
}

export type CancelOutcome = "stopped" | "ended";
export type ClosedApproval = { type: string; metadata: unknown };

/**
 * Close every approval of a run that ends by a stop, and an open HANDOFF ledger with it. Inside the transaction of the stop
 * and BEFORE the run is written (lock order approval -> run, rows by id). A stop that is refused afterwards rolls them back.
 * `keep`: what a run that ended by itself leaves open (run/ended-cards.ts, which locks the rows first).
 */
export async function closeOpenApprovals(
  tx: Prisma.TransactionClient, tenantId: string, runId: string, keep?: (a: ClosedApproval) => boolean,
): Promise<Array<ClosedApproval & { id: string }>> {
  const tenantScope = { pipeline: { company: { tenantId } } };
  const open = await tx.approval.findMany({
    where: { runId, status: "PENDING", run: tenantScope },
    select: { id: true, type: true, metadata: true },
    orderBy: { id: "asc" },
  });
  const closed: typeof open = [];
  for (const a of open) {
    if (keep?.(a)) continue;
    const { count } = await tx.approval.updateMany({
      where: { id: a.id, status: "PENDING", run: tenantScope },
      data: { status: "REJECTED", decidedAt: new Date() },
    });
    if (count !== 1) continue;
    closed.push(a);
    const handoffId = a.type === "HANDOFF" ? asRecord(a.metadata).handoffId : undefined;
    if (typeof handoffId === "string" && handoffId) {
      await tx.handoffLedger.updateMany({
        where: { id: handoffId, status: "OPEN", tenantId, runId },
        data: { status: "CANCELLED", completedAt: new Date() },
      });
    }
  }
  return closed;
}

/**
 * Cancel one run for a scope stop. Same order as /runs/:id/stop: open approvals are closed FIRST (and an open
 * HANDOFF ledger with them), the run is transitioned SECOND, so a concurrent approve cannot deadlock or revive
 * it. A run that already reached a terminal state other than CANCELLED rolls the closures back ("ended").
 * The approvals it closed are added to `closed` after the commit, for endQuestions.
 */
export async function cancelRunForScope(actor: Actor, runId: string, latchId: string, closed: ClosedApproval[]): Promise<CancelOutcome> {
  const tenantId = actor.tenantId;
  const tenantScope = { pipeline: { company: { tenantId } } };
  class Ended extends Error {}
  const closedRows: Array<ClosedApproval & { id: string }> = [];
  try {
    const outcome = await tenantTx(async (tx) => {
      closedRows.push(...await closeOpenApprovals(tx, tenantId, runId));
      const closedIds = closedRows.map(a => a.id);
      const o = await transitionRun(tx, runId, "CANCELLED", {
        tenantId,
        extra: { completedAt: new Date() },
        onlyIfStatus: [...STOPPABLE] as Stoppable[],
        legacyUnchecked: true,
      });
      if (!o.ok) {
        const current = await tx.run.findFirst({ where: { id: runId, ...tenantScope }, select: { status: true } });
        if (current?.status !== "CANCELLED") throw new Ended();
        // Cancelled by someone else (single-run Stop, expiry) and nothing closed here: not ours to report as stopped.
        if (!closedIds.length) return "ended" as const;
      }
      for (const id of closedIds) {
        await tx.activityLog.create({
          data: { tenantId, actor: actor.userId, action: "approval.closed_by_stop", resource: "approval", resourceId: id, details: { runId, closedBy: "system:scope_stop", latchId } },
        });
      }
      if (o.ok && !o.noop) {
        await tx.activityLog.create({
          data: { tenantId, actor: actor.userId, action: "run.stop", resource: "run", resourceId: runId, details: { scopeStop: latchId } },
        });
      }
      return "stopped" as const;
    });
    closed.push(...closedRows);
    return outcome;
  } catch (err) {
    if (err instanceof Ended) return "ended";
    throw err;
  }
}

export interface EngageResult {
  latchId: string;
  stopped: string[];
  ended: string[];
  failed: string[];
}

/**
 * Engage: the latch row commits FIRST, so a run that starts during the fan-out is already refused by the
 * governance gate. Fan-out failures are reported, never hidden; the latch stays engaged either way.
 */
export async function engageScopeStop(actor: Actor, scope: StopScope, companyId: string | null, reason: string | null): Promise<EngageResult> {
  const key = scopeKey(actor.tenantId, scope);
  const row = await tenantTx((tx) => tx.activityLog.create({
    data: {
      tenantId: actor.tenantId, actor: actor.userId, action: engageAction(key), resource: key.resource, resourceId: key.resourceId,
      details: { scope: scope.kind, ...(companyId ? { companyId } : {}), ...(reason ? { reason } : {}) },
    },
    select: { id: true },
  }));
  const result: EngageResult = { latchId: row.id, stopped: [], ended: [], failed: [] };
  const closed: ClosedApproval[] = [];
  for (const runId of await runsInScope(actor.tenantId, scope, companyId)) {
    try {
      result[await cancelRunForScope(actor, runId, row.id, closed)].push(runId);
    } catch (err) {
      logger.error({ err, runId, latchId: row.id }, "scope stop could not cancel run");
      result.failed.push(runId);
    }
  }
  // Only now: closing a phone question can wait for a push on its way, and no run may go on meanwhile.
  await endQuestions(actor.tenantId, closed);
  return result;
}

/** Release every engage row of this key that is active now. Returns the released ids (empty = nothing to do). */
export async function releaseScopeStop(actor: Actor, scope: StopScope): Promise<string[]> {
  const key = scopeKey(actor.tenantId, scope);
  return tenantTx(async (tx) => {
    const active = await readActiveLatches(tx as unknown as LedgerReader, actor.tenantId, [key]);
    if (!active.length) return [];
    const ids = active.map((l) => l.id);
    await tx.activityLog.create({
      data: { tenantId: actor.tenantId, actor: actor.userId, action: releaseAction(key), resource: key.resource, resourceId: key.resourceId, details: { releases: ids } },
    });
    return ids;
  });
}
