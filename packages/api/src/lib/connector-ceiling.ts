// Paid connector calls under the provider spend cap (CAPPED_CONNECTOR_CALLS). Rules: modules/marketplace/connector-spend.md.
//
// A model call is held in the spend store; a paid tool has a record of its own (approval/paid-spend.ts). This is where the two meet:
// the approved estimate must fit every limit the cap checks (account, company, project, agent, run, job), read with the spend store's
// own rule and under the same tenant fence, in the transaction that writes the reservation. So two calls at once, of a model or of a
// connector, never use the same room. The reservation counts from then on for both (lib/uncovered-cost.ts).
import type { Prisma } from "@prisma/client";
import { mayWork, type RerunStand } from "../modules/run/rerun-stand";
import { type Balances, scopes } from "../modules/spend-cap/reservation";
import { customerBudgetSet, outsideLedger, projectLimit } from "./provider-authority";
import { balancesOf, COVERAGE_READS, publishReserved } from "./spend-store";
import { clientUsage } from "./usage-report-store";

type Tx = Prisma.TransactionClient;
type At = { tenantId: string; companyId: string; runId: string; runStepId: string; rerun?: RerunStand };
type Room = { ok: true; start: Date; balances: Balances; ids: { companyId: string; projectId: string; agentId: string } } | { ok: false; error: string };

const UNREAD = "the monthly spend could not be read; the action was not run";
const monthOf = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
const STEP = { agentId: true, run: { select: { status: true, completedAt: true, budgetUsd: true, jobBudget: true, pipelineId: true,
  pipeline: { select: { config: true, company: { select: { config: true } } } } } } } satisfies Prisma.RunStepSelect;
type StepRow = Prisma.RunStepGetPayload<{ select: typeof STEP }>;
type Ids = Extract<Room, { ok: true }>["ids"];

/** All six limits with what counts against them. Null = they cannot be read. */
async function balancesNow(tx: Tx, { tenantId, companyId, runId, runStepId }: At, ids: Ids, start: Date, run: StepRow["run"]): Promise<Balances | null> {
  for (let n = 0; n < COVERAGE_READS; n++) {
    const client = await clientUsage(tx, tenantId, { ...ids, runId }, start);
    // A call of unknown cost cannot be measured against a budget (provider-authority.ts).
    if (client.unknownCostCalls > 0 && await customerBudgetSet(tx, { tenantId, runId, companyId, runStepId })) return null;
    const outside = await outsideLedger(tx, tenantId, { ...ids, runId }, start, projectLimit(run.pipeline.config), client);
    const view = await balancesOf(tx, tenantId, { ...ids, runId, outside }, start, run);
    if (view.balances || !view.uncovered) return view.balances;
  }
  return null;
}

/**
 * Does `needMicros` fit every limit now? `reserve`: the caller writes its row in this same transaction, so the tenant's fence is
 * taken first and kept, as the spend store does. Without it this is only a look ahead (`waiting`: the run may wait for a person).
 * Anything that cannot be read refuses; a database error is thrown and the caller refuses.
 */
export async function connectorRoom(tx: Tx, at: At, needMicros: number | null, how: { reserve: boolean; waiting?: boolean }): Promise<Room> {
  const { tenantId, companyId, runId, runStepId } = at;
  if (needMicros === null || !Number.isSafeInteger(needMicros) || needMicros <= 0) return { ok: false, error: "the cost of this paid call could not be estimated; the action was not run" };
  let fence: { halted: boolean; observedAt: Date } | null;
  if (how.reserve) {
    await tx.spendFence.createMany({ data: [{ tenantId }], skipDuplicates: true });
    fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun: null, revision: { increment: 1 } } });
  } else fence = await tx.spendFence.findUnique({ where: { tenantId } });
  if (fence?.halted) return { ok: false, error: "spending is stopped for this account after an overrun; the action was not run" };
  const now = how.reserve ? fence!.observedAt : new Date();
  const start = monthOf(now);
  const step = await tx.runStep.findFirst({
    where: { id: runStepId, runId, ...(how.waiting ? {} : { status: "RUNNING" }), run: { pipeline: { companyId, company: { tenantId, status: "ACTIVE" } } } },
    select: STEP,
  });
  if (!step?.agentId || (!how.waiting && !mayWork(at.rerun, step.run))) return { ok: false, error: "the run is not running; the paid call was not started" };
  const ids = { companyId, projectId: step.run.pipelineId, agentId: step.agentId };
  const balances = await balancesNow(tx, at, ids, start, step.run);
  if (!balances) return { ok: false, error: UNREAD };
  for (const scope of scopes) {
    const { limit, spent, open } = balances[scope];
    if (limit === null || spent + open + BigInt(needMicros) <= limit) continue;
    return { ok: false, error: scope === "run" || scope === "job" ? "the estimated cost is above the remaining budget; the action was not run"
      : `the monthly spend limit of the ${scope === "tenant" ? "account" : scope} does not cover it; the action was not run` };
  }
  return { ok: true, start, balances, ids };
}

/** The warnings on the monthly limits, next to the reservation: 80 % reached, used up. */
export async function connectorReserved(tx: Tx, at: At, room: Extract<Room, { ok: true }>, spendId: string, estimateMicros: number): Promise<void> {
  await publishReserved(tx, { tenantId: at.tenantId, runId: at.runId, callId: spendId, ...room.ids }, room.start, room.balances, BigInt(estimateMicros));
}

/**
 * The warnings of a bill above its reservation, whose row is written already: a limit that only the excess reached or broke. Spending is
 * not stopped by it (the outside service was allowed to be asked); the next call finds no room. A bill of an ended month warns of nothing.
 */
export async function connectorBilledOver(tx: Tx, at: At, spendId: string, excessMicros: number): Promise<void> {
  const { tenantId, companyId, runId, runStepId } = at;
  const fence = await tx.spendFence.update({ where: { tenantId }, data: { targetRun: null, revision: { increment: 1 } } });
  const start = monthOf(fence.observedAt);
  const row = await tx.activityLog.findFirst({ where: { id: spendId, tenantId, createdAt: { gte: start } }, select: { id: true } });
  const step = row && await tx.runStep.findFirst({ where: { id: runStepId, runId, run: { pipeline: { companyId, company: { tenantId } } } }, select: STEP });
  if (!step?.agentId) return;
  const ids = { companyId, projectId: step.run.pipelineId, agentId: step.agentId };
  const now = await balancesNow(tx, at, ids, start, step.run);
  if (!now) throw new Error("Unreadable limits");
  const excess = BigInt(excessMicros);
  const before = Object.fromEntries(scopes.map(scope => [scope, { ...now[scope], spent: now[scope].spent - excess }])) as Balances;
  await publishReserved(tx, { tenantId, runId, callId: spendId, ...ids }, start, before, excess);
}
