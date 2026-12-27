// MAL-01 gap 7: settle provider holds that an ambiguous failure left open.
//
// A timeout, 5xx or lost response after the request reached the wire may
// have been charged on the customer's own key. We hold no usage-readback API
// for tenant keys (policy point 6: no mandatory key or content upload), so
// such a hold stays open at its worst case. Left alone it would count against
// the customer's budgets for ever and never appear as settled spend.
//
// This sweep closes an open tenant-key hold once it is older than the grace
// window by settling it at its own maximum: the pre-call worst case the
// gateway already approved, and adds the same amount to the run and step cost
// (budgets treat settled holds as inside those costs; the failed turn never
// wrote its cost). Settling at the maximum never under-counts (the
// provider cannot have charged more than the bound, else the overrun path
// halts the tenant), never raises an overrun, and is recorded distinctly
// (`model.hold.settled-worst-case`) so a later dashboard can tell it from a
// receipt-backed settlement. A hold whose answer came from another model or
// provider (`model.hold.identity-mismatch`) is never auto-settled: its real
// cost may exceed the bound, so it stays open for review. Platform holds cannot exist under the policy and
// are left untouched.
import { Prisma, type SpendHold } from "@prisma/client";
import { prisma, tenantTx } from "./db";
import { logger } from "./logger";
import { runWithTenant, runWithoutTenant } from "./tenant-context";
import { spendStore } from "./spend-store";
import { sweepSessionHolds } from "./session-hold-store";
import { resolveHold } from "../modules/spend-cap/reservation";
import { HOLD_IDENTITY_MISMATCH } from "./provider-reservation";
import { addSweptModelCost, modelCostsEnabled } from "../modules/pipeline/model-cost";

type Tx = Prisma.TransactionClient;

/** A live call is bounded by a 120 s permit plus the transport's timeouts; a day is far past any of them. */
export const HOLD_SETTLEMENT_GRACE_MS = 24 * 60 * 60 * 1000;
export const HOLD_SETTLEMENT_INTERVAL_MS = 60 * 60 * 1000;
const TENANT_PAGE = 500;
const HOLDS_PER_PAGE = 200;
const MAX_HOLDS_PER_TICK = 5_000;

export type HoldSettlementResult = { tenants: number; settled: number; skipped: number; errors: number };

/** Holds on a customer's own key: the company's, or a member's (EKP-03 c). */
const CUSTOMER_PAYERS = ["tenant", "member"];

/** True when this open hold may be closed at its worst case now. */
export function staleTenantHold(row: Pick<SpendHold, "state" | "keySource" | "payer" | "createdAt" | "actual" | "closedAt">,
    now: number, graceMs = HOLD_SETTLEMENT_GRACE_MS): boolean {
  return row.state === "open" && row.actual === null && row.closedAt === null &&
    CUSTOMER_PAYERS.includes(row.keySource) && row.payer === row.keySource &&
    row.createdAt instanceof Date && now - row.createdAt.getTime() >= graceMs;
}

/** Settle one tenant's stale open holds. Runs inside that tenant's context. */
export async function settleTenantHolds(tenantId: string, opts: { now?: number; graceMs?: number } = {}) {
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? HOLD_SETTLEMENT_GRACE_MS;
  const cutoff = new Date(now - graceMs);
  return runWithTenant(tenantId, async () => {
    let settled = 0;
    let skipped = 0;
    // Page through every stale hold (a permanently skipped one must not starve newer ones), bounded per tick.
    for (let cursor: { tenantId: string; callId: string } | undefined, seen = 0; seen < MAX_HOLDS_PER_TICK;) {
      const holds = await tenantTx(tx => tx.spendHold.findMany({
        where: { tenantId, state: "open", OR: CUSTOMER_PAYERS.map(p => ({ keySource: p, payer: p })), createdAt: { lte: cutoff } },
        orderBy: [{ createdAt: "asc" }, { callId: "asc" }], take: HOLDS_PER_PAGE,
        ...(cursor ? { cursor: { tenantId_callId: cursor }, skip: 1 } : {}),
      }));
      if (holds.length === 0) break;
      seen += holds.length;
      cursor = { tenantId, callId: holds[holds.length - 1].callId };
      // A hold answered by another model or provider may cost more than its bound: never auto-settle it.
      const flagged = holds.length === 0 ? new Set<string>() : new Set((await tenantTx(tx => tx.activityLog.findMany({
        where: { tenantId, action: HOLD_IDENTITY_MISMATCH, resource: "run", resourceId: { in: [...new Set(holds.map(h => h.runId))] } },
        select: { details: true },
      }))).map(e => String((e.details as { callId?: unknown } | null)?.callId ?? "")));
      for (const hold of holds) {
        if (flagged.has(hold.callId)) { skipped++; continue; }
        const call = Object.freeze({ tenantId, callId: hold.callId, binding: hold.binding });
        const store = spendStore({
          target: () => null,
          admit: async () => null,
          // Re-check the row under the tenant fence: only a still-open, still-stale tenant hold settles.
          async reconcile(tx: Tx, _call, row, change) {
            if (!staleTenantHold(row, opts.now ?? Date.now(), graceMs) || change.state !== "settled" || change.actual !== row.maximum) {
              return false;
            }
            // Budgets count settled holds as already inside run/step costs (outside ledger: legacy = max(run, step) - settled).
            // The failed turn never wrote its cost, so add the settled amount there too, else it would vanish from budgets.
            const usd = new Prisma.Decimal(row.maximum.toString()).div(1_000_000);
            const own = { pipeline: { company: { tenantId } } };
            // GOZ-04: a leg that is still paying writes absolute figures over this amount, and its per-model record
            // with them: wait for a later tick. A pause or a stop changes the run at once while the turn goes on, so
            // the steps count too. The run is locked first (the order of every run writer), so none starts in between.
            // Only what began within the grace can still be paying: a crashed worker leaves its step row RUNNING for
            // good (the retry opens a new one), and that must not keep the worst case in the budgets for ever.
            if (modelCostsEnabled()) {
              await tx.$queryRaw`
                SELECT r.id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
                WHERE r.id = ${row.runId} AND c.tenant_id = ${tenantId} FOR NO KEY UPDATE OF r`;
              const fresh = { gt: new Date((opts.now ?? Date.now()) - graceMs) };
              if (await tx.run.count({ where: { id: row.runId, ...own, OR: [
                { status: "RUNNING", OR: [{ startedAt: fresh }, { steps: { some: { OR: [{ startedAt: fresh }, { createdAt: fresh }] } } }] },
                { steps: { some: { status: "RUNNING", startedAt: fresh } } },
              ] } })) return false;
            }
            const step = await tx.runStep.findFirst({ where: { id: row.stepId, runId: row.runId, run: own }, select: { costUsd: true } });
            const run = await tx.run.findFirst({ where: { id: row.runId, ...own }, select: { costUsd: true } });
            if (!step || !run) return false;
            // Atomic increment (a concurrent cost write cannot drop it); a NULL cost is set instead (NULL + x is NULL).
            await tx.runStep.updateMany({ where: { id: row.stepId, runId: row.runId, run: own },
              data: { costUsd: step.costUsd === null ? usd : { increment: usd } } });
            await tx.run.updateMany({ where: { id: row.runId, ...own }, data: { costUsd: run.costUsd === null ? usd : { increment: usd } } });
            // GOZ-04: and to the same step's per-model record, or the match would show this call as missing there.
            await addSweptModelCost(tx, { tenantId, runId: row.runId, stepId: row.stepId, model: row.model,
              micros: row.maximum, priorStepUsd: Number(step.costUsd ?? 0) });
            await tx.activityLog.create({ data: {
              tenantId, actor: "system", resource: "run", resourceId: row.runId, action: "model.hold.settled-worst-case",
              details: { callId: row.callId, runStepId: row.stepId, maximumMicros: row.maximum.toString(),
                openedAt: row.createdAt.toISOString(), reason: "no-receipt-within-grace" },
            } });
            return { verified: true as const, outside: null };
          },
        });
        const state = await resolveHold(store, call, { tenantId, callId: hold.callId, binding: hold.binding, outside: null,
          kind: "final", actual: hold.maximum } as Parameters<typeof resolveHold>[2]);
        if (state === "settled") settled++;
        else skipped++;
      }
      if (holds.length < HOLDS_PER_PAGE) break;
    }
    return { settled, skipped };
  });
}

/** Cron entry: every tenant, one tenant context at a time (spend_holds is tenant-scoped by RLS). */
export function runHoldSettlement(opts: { now?: number; graceMs?: number } = {}): Promise<HoldSettlementResult> {
  return runWithoutTenant("cron:hold-settlement", async () => {
    const result: HoldSettlementResult = { tenants: 0, settled: 0, skipped: 0, errors: 0 };
    for (let cursor: string | undefined; ;) {
      const page = await prisma.tenant.findMany({
        select: { id: true }, orderBy: { id: "asc" }, take: TENANT_PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const { id } of page) {
        result.tenants++;
        try {
          const r = await settleTenantHolds(id, opts);
          result.settled += r.settled;
          result.skipped += r.skipped;
        } catch (err) {
          result.errors++;
          logger.error({ err, tenantId: id }, "hold settlement: tenant failed, continuing");
        }
        // KOD-10: holds of client sessions, closed the same way at their worst case, also when the step above failed.
        try {
          result.settled += await sweepSessionHolds(id, { now: opts.now ?? Date.now(), graceMs: opts.graceMs ?? HOLD_SETTLEMENT_GRACE_MS });
        } catch (err) {
          result.errors++;
          logger.error({ err, tenantId: id }, "hold settlement: session holds failed, continuing");
        }
      }
      if (page.length < TENANT_PAGE) break;
      cursor = page[page.length - 1].id;
    }
    if (result.settled || result.errors) logger.info(result, "hold settlement tick");
    return result;
  });
}

/**
 * Whether any tenant still has an open hold on a customer's key, of a run or of a session of any kind. Includes one flagged for review
 * (`model.hold.identity-mismatch`), which the sweep never closes: it keeps the hourly tick alive, which only costs reads.
 */
export function anyOpenHold(): Promise<boolean> {
  return runWithoutTenant("cron:hold-settlement", async () => {
    for (let after: string | undefined; ;) {
      // Not a Prisma cursor: when that tenant is deleted meanwhile, the next page would be empty and holds missed.
      const page = await prisma.tenant.findMany({
        select: { id: true }, orderBy: { id: "asc" }, take: TENANT_PAGE,
        ...(after ? { where: { id: { gt: after } } } : {}),
      });
      for (const { id: tenantId } of page) {
        const open = await runWithTenant(tenantId, () => tenantTx(async tx =>
          await tx.spendHold.findFirst({
            where: { tenantId, state: "open", OR: CUSTOMER_PAYERS.map(p => ({ keySource: p, payer: p })) }, select: { callId: true },
          }) ?? await tx.spendSessionHold.findFirst({ where: { tenantId, state: "open" }, select: { callId: true } }))).catch((err) => {
            logger.error({ err, tenantId }, "hold settlement: look failed, sweeping"); // the sweep handles each tenant's fault alone
            return true;
          });
        if (open) return true;
      }
      if (page.length < TENANT_PAGE) return false;
      after = page[page.length - 1].id;
    }
  });
}

let timer: NodeJS.Timeout | null = null;

const capOn = () => process.env.PROVIDER_SPEND_CAP === "true";

/**
 * Hourly. New holds are made only under PROVIDER_SPEND_CAP=true, but holds that are open when the cap is switched off
 * must still be closed. So with the cap off it looks every hour and does the full sweep only while a hold is open. It
 * never ends by itself: a worker that still has the cap on may open holds later.
 */
export function initHoldSettlement(): void {
  if (timer) return;
  let running = false;
  timer = setInterval(() => {
    if (running) return; // a long tick is not started twice
    running = true;
    void (async () => {
      if (capOn() || await anyOpenHold()) await runHoldSettlement();
    })().catch((err) => logger.error({ err }, "hold settlement tick failed")).finally(() => { running = false; });
  }, HOLD_SETTLEMENT_INTERVAL_MS);
  timer.unref();
  logger.info({ capOn: capOn() }, "Hold settlement initialized (1 h tick, 24 h grace, worst-case settlement)");
}

export function stopHoldSettlement(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
