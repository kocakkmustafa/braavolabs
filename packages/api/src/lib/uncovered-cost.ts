// Run and step costs that no settled spend hold shows, for one budget scope.
//
// The recorded cost of a run or step and its settled holds describe the same
// calls, so a budget counts the holds and, on top, only what the costs show
// beyond them (spend from before the ledger was switched on). Each run is
// compared with its own holds, and so is each step: a settled call whose cost
// is not written yet (the step is at work, or its worker died) must not hide
// what another run or step spent without a hold. A run counts with the larger
// of its own rest and that of its steps. Inside one step, and
// for a manager's own cost on its run, the two cannot be told apart (spend-policy.md, gap 11).
//
// Paid connector calls made under the provider spend cap (CAPPED_CONNECTOR_CALLS) have no hold. Their reservation counts from the
// moment it is written (`ceilingPaid`), also when the worker died before any cost was written. Once the step cost holds the call the
// two describe the same money, so per step the larger one counts.
import { Prisma } from "@prisma/client";
import { recordedCharges, SPEND_ACTION } from "../modules/approval/paid-spend";

type Tx = Prisma.TransactionClient;
export type CostScope = { companyId?: string; projectId?: string; agentId?: string; runId?: string };

/**
 * One paid connector call that counts against the cap. `at` null = its step is gone: the scopes written on the row say where it counts,
 * and one without them counts for every scope of the tenant.
 */
export type CeilingCall = { runId: string; micros: bigint; scope: { companyId: string; projectId: string; agentId: string } | null;
  at: { stepId: string; agentId: string | null; projectId: string; companyId: string; runCreatedAt: Date } | null };
/** More calls than this are never added up in part: unreadable. */
const CALL_READ_CAP = 10_000;

/**
 * The paid connector calls reserved since `since` (null: ever), of the tenant or of one run. Each counts with its approved estimate
 * until its real cost is on record; a bill above the estimate counts in full. Throws when the record cannot be added up.
 */
export async function ceilingPaid(tx: Tx, tenantId: string, since: Date | null, runId?: string): Promise<CeilingCall[]> {
  const rows = await tx.activityLog.findMany({
    where: { tenantId, resource: "run", action: SPEND_ACTION.reserve, details: { path: ["ceiling"], equals: true },
      ...(runId === undefined ? {} : { resourceId: runId }), ...(since ? { createdAt: { gte: since } } : {}) },
    select: { id: true, action: true, resourceId: true, details: true }, take: CALL_READ_CAP + 1,
  });
  if (rows.length === 0) return [];
  const unreadable = () => new Error("Incomplete connector ledger");
  if (rows.length > CALL_READ_CAP) throw unreadable();
  const byRun = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.resourceId) throw unreadable();
    byRun.set(row.resourceId, [...byRun.get(row.resourceId) ?? [], row]);
  }
  const ends = await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: { in: [...byRun.keys()] }, action: { in: [SPEND_ACTION.adjust, SPEND_ACTION.result] } },
    select: { id: true, action: true, resourceId: true, details: true }, take: 4 * CALL_READ_CAP + 1,
  });
  if (ends.length > 4 * CALL_READ_CAP) throw unreadable();
  const endsOf = new Map<string, typeof ends>();
  const billed = new Map<string, number>();
  for (const row of ends) {
    if (row.action === SPEND_ACTION.adjust) { endsOf.set(row.resourceId!, [...endsOf.get(row.resourceId!) ?? [], row]); continue; }
    const { spendId, billedMicros } = row.details as { spendId?: unknown; billedMicros?: unknown };
    if (typeof spendId === "string" && Number.isSafeInteger(billedMicros)) billed.set(spendId, Math.max(billed.get(spendId) ?? 0, billedMicros as number));
  }
  const stepOf = (row: { details: unknown }) => (row.details as { runStepId?: unknown }).runStepId;
  const stepIds = [...new Set(rows.map(stepOf).filter((id): id is string => typeof id === "string"))];
  const steps = new Map((await tx.runStep.findMany({
    where: { id: { in: stepIds }, run: { pipeline: { company: { tenantId } } } },
    select: { id: true, agentId: true, run: { select: { id: true, createdAt: true, pipelineId: true, pipeline: { select: { companyId: true } } } } },
  })).map(s => [s.id, s]));
  const calls: CeilingCall[] = [];
  for (const [id, own] of byRun) {
    const { charges } = recordedCharges([...own, ...endsOf.get(id) ?? []], { tenantId, runId: id });
    if (!charges) throw unreadable();
    for (const row of own) {
      const step = steps.get(String(stepOf(row)));
      const { companyId, projectId, agentId } = row.details as Record<string, unknown>;
      calls.push({ runId: id, scope: typeof companyId === "string" && typeof projectId === "string" && typeof agentId === "string" ? { companyId, projectId, agentId } : null,
        micros: BigInt(Math.max(charges.get(row.id)!, billed.get(row.id) ?? 0)),
        at: step && step.run.id === id ? { stepId: step.id, agentId: step.agentId, projectId: step.run.pipelineId,
          companyId: step.run.pipeline.companyId, runCreatedAt: step.run.createdAt } : null });
    }
  }
  return calls;
}

/** The calls of one scope: those the steps below can hold already, per step, and the sum of those they cannot show. */
function inScope(calls: readonly CeilingCall[], { companyId, projectId, agentId, runId }: CostScope, since: Date | null) {
  const steps = new Map<string, bigint>();
  let alone = 0n;
  for (const { runId: run, micros, at, scope } of calls) {
    if (runId !== undefined && run !== runId) continue;
    const own = at ?? scope;
    if (own && ((companyId !== undefined && own.companyId !== companyId) || (projectId !== undefined && own.projectId !== projectId) ||
        (agentId !== undefined && own.agentId !== null && own.agentId !== agentId))) continue;
    // A run from before the period brings no step cost in, and a step without an agent none for an agent.
    if (!at || (since && at.runCreatedAt < since) || (agentId !== undefined && at.agentId === null)) alone += micros;
    else steps.set(at.stepId, (steps.get(at.stepId) ?? 0n) + micros);
  }
  return { steps, alone };
}

/** Runs created since `since`, or the whole life of the runs when it is null. An agent's scope reads steps only: a run's cost names no agent. */
export async function uncoveredCost(tx: Tx, tenantId: string, scope: CostScope, since: Date | null,
    calls?: readonly CeilingCall[]): Promise<bigint> {
  const { companyId, projectId, agentId, runId } = scope;
  const paid = inScope(calls ?? await ceilingPaid(tx, tenantId, since, runId), scope, since);
  const paidSteps = JSON.stringify([...paid.steps].map(([id, micros]) => ({ id, micros: String(micros) })));
  const all = Prisma.empty;
  const at = since && Prisma.sql`${since.toISOString()}::timestamptz`; // a run's column has no zone and holds UTC, a hold's has one
  const [row] = await tx.$queryRaw<{ spent: bigint }[]>`
    WITH period AS (
      SELECT r.id, r.cost_usd FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
      WHERE c.tenant_id = ${tenantId}
        ${at ? Prisma.sql`AND r.created_at >= (${at} AT TIME ZONE 'UTC')` : all}
        ${companyId === undefined ? all : Prisma.sql`AND c.id = ${companyId}`}
        ${projectId === undefined ? all : Prisma.sql`AND p.id = ${projectId}`}
        ${runId === undefined ? all : Prisma.sql`AND r.id = ${runId}`}
    ), held AS (
      SELECT h.run_id, h.step_id, sum(h.actual) AS actual FROM spend_holds h JOIN period r ON r.id = h.run_id
      WHERE h.tenant_id = ${tenantId} AND h.state = 'settled'
        ${at ? Prisma.sql`AND h.closed_at >= ${at}` : all}
        ${agentId === undefined ? all : Prisma.sql`AND h.agent_id = ${agentId}`}
      GROUP BY h.run_id, h.step_id
    ), paid AS (
      SELECT x.id, x.micros FROM jsonb_to_recordset(${paidSteps}::jsonb) AS x(id text, micros bigint)
    ), steps AS (
      SELECT s.run_id, sum(greatest(round(s.cost_usd * 1000000) - coalesce(h.actual, 0), c.micros, 0)) AS bare
      FROM run_steps s JOIN period r ON r.id = s.run_id LEFT JOIN held h ON h.run_id = s.run_id AND h.step_id = s.id
        LEFT JOIN paid c ON c.id = s.id
      WHERE (s.cost_usd IS NOT NULL OR c.id IS NOT NULL) ${agentId === undefined ? all : Prisma.sql`AND s.agent_id = ${agentId}`}
      GROUP BY s.run_id
    )
    SELECT coalesce(sum(greatest(
      ${agentId === undefined ? Prisma.sql`round(r.cost_usd * 1000000) - coalesce(h.actual, 0)` : Prisma.sql`0`}, s.bare, 0)), 0)::bigint AS spent
    FROM period r LEFT JOIN steps s ON s.run_id = r.id
      LEFT JOIN (SELECT run_id, sum(actual) AS actual FROM held GROUP BY run_id) h ON h.run_id = r.id`;
  return row.spent + paid.alone;
}
