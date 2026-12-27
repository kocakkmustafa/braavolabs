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
import { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;
export type CostScope = { companyId?: string; projectId?: string; agentId?: string; runId?: string };

/** Runs created since `since`, or the whole life of the runs when it is null. An agent's scope reads steps only: a run's cost names no agent. */
export async function uncoveredCost(tx: Tx, tenantId: string, scope: CostScope, since: Date | null): Promise<bigint> {
  const { companyId, projectId, agentId, runId } = scope;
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
    ), steps AS (
      SELECT s.run_id, sum(greatest(round(s.cost_usd * 1000000) - coalesce(h.actual, 0), 0)) AS bare
      FROM run_steps s JOIN period r ON r.id = s.run_id LEFT JOIN held h ON h.run_id = s.run_id AND h.step_id = s.id
      WHERE s.cost_usd IS NOT NULL ${agentId === undefined ? all : Prisma.sql`AND s.agent_id = ${agentId}`}
      GROUP BY s.run_id
    )
    SELECT coalesce(sum(greatest(
      ${agentId === undefined ? Prisma.sql`round(r.cost_usd * 1000000) - coalesce(h.actual, 0)` : Prisma.sql`0`}, s.bare, 0)), 0)::bigint AS spent
    FROM period r LEFT JOIN steps s ON s.run_id = r.id
      LEFT JOIN (SELECT run_id, sum(actual) AS actual FROM held GROUP BY run_id) h ON h.run_id = r.id`;
  return row.spent;
}
