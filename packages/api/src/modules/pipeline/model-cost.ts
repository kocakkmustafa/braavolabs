import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { STEP_COST_DRAIN } from "./step-cost";
import { isManagerDispatchRow } from "./reserved-step-names";

// GOZ-04 (BRA-394): the second record of what a run paid, per model
// (`run_model_costs`). It is fed by the loop's own paid-turn notice, not by the
// spend holds, so the receipts can be matched against it model by model.
// Written only while RUN_RECEIPT_USAGE is on, the switch of the view that reads
// it. No row means "not known per model", never zero.
// See ../run/receipt-match.md.
type Tx = Prisma.TransactionClient;
const MODEL_ROW_CAP = 200;
// A write holds the step's row lock, which the step's own last write needs: it never waits long for another lock,
// and a slow database ends it soon after the exit's own bounded wait.
const WRITE_LIMIT = { lockMs: 1000, maxWait: 5000, timeout: 5000 };

export const modelCostsEnabled = () => process.env.RUN_RECEIPT_USAGE === "true";
const readable = (model: string) => model.length > 0 && Array.from(model).length <= 256;

export type ModelCosts = {
  /** One paid model turn. Never waits and never throws. Without a model (tools, local CLI) nothing is recorded. */
  add: (deltaUsd: number, model?: string) => void;
  /** Stop, then wait (bounded, like the step's cost write) until what was added is written. */
  finish: () => Promise<void>;
};

const OFF: ModelCosts = { add: () => {}, finish: async () => {} };

/**
 * The recorder of ONE leg of one unit: a step, or the manager of the run
 * (`stepId: null`). `claim` is the step row this worker holds; a write lands
 * only while that row is RUNNING with this worker's start time, checked under a
 * row lock in the write's own transaction. The figure is cumulative over legs:
 * the rows of the unit are read once, after the claim, and every write is an
 * absolute amount that can only raise a row, so a repeated write changes nothing.
 * `priorUsd` is what earlier legs already recorded on the unit: when they left
 * no model rows, this leg records none either (a part must not look like the whole).
 */
export function createModelCosts(o: {
  tenantId: string;
  runId: string;
  stepId: string | null;
  claim: { id: string; startedAt: Date | null };
  priorUsd: number;
}): ModelCosts {
  const { claim } = o;
  if (!modelCostsEnabled() || !claim.startedAt) return OFF;
  const startedAt = claim.startedAt;
  const paid = new Map<string, number>();
  let base: Map<string, number> | null = null;
  let stopped = false;
  let closed = false;
  let dirty = false;
  let pump: Promise<void> | null = null;

  const write = () => tenantTx(async (tx) => {
    await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${WRITE_LIMIT.lockMs}ms`}, true)`;
    // Tenant, run, step: the order every other writer of a run uses. The insert's foreign keys need the
    // first two anyway; taking them after the step would be a deadlock with a tool or manager claim.
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${o.tenantId} FOR KEY SHARE`;
    await tx.$queryRaw`
      SELECT r.id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
      WHERE r.id = ${o.runId} AND c.tenant_id = ${o.tenantId}
      FOR KEY SHARE OF r`;
    const own = await tx.$queryRaw<{ id: string }[]>`
      SELECT s.id FROM run_steps s
        JOIN runs r ON r.id = s.run_id
        JOIN pipelines p ON p.id = r.pipeline_id
        JOIN companies c ON c.id = p.company_id
      WHERE s.id = ${claim.id} AND s.run_id = ${o.runId} AND c.tenant_id = ${o.tenantId}
        AND s.status = 'RUNNING' AND s.started_at = (${startedAt}::timestamptz AT TIME ZONE 'UTC')
      FOR SHARE OF s`;
    if (own.length !== 1) return "lost" as const;
    let before = base;
    if (!before) {
      const rows = await tx.runModelCost.findMany({
        where: { tenantId: o.tenantId, runId: o.runId, stepId: o.stepId },
        select: { model: true, costUsd: true },
        take: MODEL_ROW_CAP + 1,
      });
      if (rows.length > MODEL_ROW_CAP || (rows.length === 0 && o.priorUsd > 0)) return "unknown" as const;
      before = new Map(rows.map((row) => [row.model, Number(row.costUsd)]));
      // Kept at once: when this write commits but its answer is lost, the retry must not read our own amount as an earlier leg's.
      base = before;
    }
    for (const [model, usd] of paid) {
      const total = (before.get(model) ?? 0) + usd;
      await tx.$executeRaw`
        INSERT INTO run_model_costs (tenant_id, run_id, step_id, model, cost_usd)
        SELECT ${o.tenantId}, ${o.runId}, ${o.stepId}, ${model}, round(${total}::numeric, 6)
        WHERE round(${total}::numeric, 6) > 0
        ON CONFLICT (run_id, step_id, model) DO UPDATE SET cost_usd = excluded.cost_usd
        WHERE run_model_costs.cost_usd < excluded.cost_usd`;
    }
    return "written" as const;
  }, { maxWait: WRITE_LIMIT.maxWait, timeout: WRITE_LIMIT.timeout });

  const run = async () => {
    // Each write carries the whole amount, so one more try covers a write that failed.
    for (let failures = 0; dirty && !stopped && failures < 2;) {
      dirty = false;
      try {
        if (await write() !== "written") stopped = true;
      } catch (err) {
        dirty = true;
        failures++;
        const code = (err as { code?: unknown } | null)?.code;
        logger.warn({ runStepId: claim.id, errName: err instanceof Error ? err.name : typeof err,
          ...(typeof code === "string" && /^[A-Za-z0-9_]{1,24}$/.test(code) ? { errCode: code } : {}) },
        "model cost write failed (non-fatal)");
      }
    }
  };
  const start = () => { if (!pump) pump = run().finally(() => { pump = null; }); };

  return {
    add(deltaUsd, model) {
      if (closed || stopped || typeof model !== "string" || !readable(model)) return;
      if (typeof deltaUsd !== "number" || !Number.isFinite(deltaUsd) || deltaUsd <= 0) return;
      paid.set(model, (paid.get(model) ?? 0) + deltaUsd);
      dirty = true;
      start();
    },
    async finish() {
      closed = true;
      if (dirty) start();
      if (!pump) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([pump, new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STEP_COST_DRAIN.maxMs);
        timer.unref?.();
      })]);
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * The worst-case sweep (hold-settlement.ts) adds a settled maximum to the step
 * and run cost; add it to the unit's model row in the same transaction. A unit
 * whose earlier cost has no model rows stays "not known per model".
 */
export async function addSweptModelCost(tx: Tx, a: {
  tenantId: string; runId: string; stepId: string; model: string; micros: bigint; priorStepUsd: number;
}): Promise<void> {
  if (!modelCostsEnabled() || a.micros <= 0n || !readable(a.model)) return;
  const step = await tx.runStep.findFirst({
    where: { id: a.stepId, runId: a.runId, run: { pipeline: { company: { tenantId: a.tenantId } } } },
    select: { name: true, stepIndex: true, agentId: true,
      run: { select: { pipeline: { select: { pipelineType: true, managerAgentId: true } } } } },
  });
  if (!step) return;
  const manager = isManagerDispatchRow(step, step.run.pipeline);
  const stepId = manager ? null : a.stepId;
  const known = await tx.runModelCost.findFirst({ where: { tenantId: a.tenantId, runId: a.runId, stepId }, select: { id: true } });
  if (!known && (manager || a.priorStepUsd > 0)) return;
  await tx.$executeRaw`
    INSERT INTO run_model_costs (tenant_id, run_id, step_id, model, cost_usd)
    VALUES (${a.tenantId}, ${a.runId}, ${stepId}, ${a.model}, ${a.micros.toString()}::numeric / 1000000)
    ON CONFLICT (run_id, step_id, model) DO UPDATE SET cost_usd = run_model_costs.cost_usd + excluded.cost_usd`;
}
