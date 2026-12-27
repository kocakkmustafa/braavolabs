// Run and step costs that no settled spend hold shows, for one budget scope.
//
// The recorded cost of a run or step and its settled holds describe the same
// calls, so a budget counts the holds and, on top, only what the costs show
// beyond them (spend from before the ledger was switched on). Each run is
// compared with its own holds, and so is each step: a settled call whose cost
// is not written yet (the step is at work, or its worker died) must not hide
// what another run or step spent without a hold.
import { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;
export type CostScope = { companyId?: string; projectId?: string; agentId?: string; runId?: string };

/** Runs created since `since`, or the whole life of the runs when it is null. An agent's scope reads steps only: a run's cost names no agent. */
export async function uncoveredCost(tx: Tx, tenantId: string, scope: CostScope, since: Date | null): Promise<bigint> {
  const { companyId, projectId, agentId, runId } = scope;
  const all = Prisma.empty;
  const [row] = await tx.$queryRaw<{ runs: bigint; steps: bigint }[]>`
    WITH period AS (
      SELECT r.id, r.cost_usd FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
      WHERE c.tenant_id = ${tenantId}
        ${since ? Prisma.sql`AND r.created_at >= (${since.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : all}
        ${companyId === undefined ? all : Prisma.sql`AND c.id = ${companyId}`}
        ${projectId === undefined ? all : Prisma.sql`AND p.id = ${projectId}`}
        ${runId === undefined ? all : Prisma.sql`AND r.id = ${runId}`}
    ), held AS (
      SELECT h.run_id, h.step_id, sum(h.actual) AS actual FROM spend_holds h JOIN period r ON r.id = h.run_id
      WHERE h.tenant_id = ${tenantId} AND h.state = 'settled' ${agentId === undefined ? all : Prisma.sql`AND h.agent_id = ${agentId}`}
      GROUP BY h.run_id, h.step_id
    )
    SELECT
      ${agentId === undefined ? Prisma.sql`(SELECT coalesce(sum(greatest(round(r.cost_usd * 1000000) - coalesce(h.actual, 0), 0)), 0)
        FROM period r LEFT JOIN (SELECT run_id, sum(actual) AS actual FROM held GROUP BY run_id) h ON h.run_id = r.id
        WHERE r.cost_usd IS NOT NULL)::bigint` : Prisma.sql`0::bigint`} AS runs,
      (SELECT coalesce(sum(greatest(round(s.cost_usd * 1000000) - coalesce(h.actual, 0), 0)), 0)
        FROM run_steps s JOIN period r ON r.id = s.run_id LEFT JOIN held h ON h.run_id = s.run_id AND h.step_id = s.id
        WHERE s.cost_usd IS NOT NULL ${agentId === undefined ? all : Prisma.sql`AND s.agent_id = ${agentId}`})::bigint AS steps`;
  return row.runs > row.steps ? row.runs : row.steps;
}
