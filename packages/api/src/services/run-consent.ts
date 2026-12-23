// EKP-03 (BRA-453): who accepted paying for a run with their own key, and for
// which plan (`runs.owner_consent_*`). Only the owner's own act on the run is
// consent; the same act by anybody else takes it away. The plan is kept as a
// hash of the steps and compared with the steps that really run: another plan
// matches nothing and spends nothing.
// Written only while MEMBER_PROVIDER_KEYS is on; without it the columns stay NULL.
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { canonicalJson } from "../modules/run/evidence-pack";

type Tx = Prisma.TransactionClient;
const on = () => process.env.MEMBER_PROVIDER_KEYS === "true";

/** The same steps give the same hash, whatever the order of their keys. */
export const planHash = (steps: unknown) => createHash("sha256").update(canonicalJson(steps ?? []), "utf8").digest("hex");

/** Columns of a run its owner starts now. Empty for a run nobody started. */
export function startConsent(ownerUserId: string | null | undefined, steps: unknown) {
  return on() && ownerUserId ? { ownerConsentUserId: ownerUserId, ownerConsentPlanHash: planHash(steps) } : {};
}

/**
 * `actor` assigned, retried, resumed or restarted this run. Call it in the
 * transaction of that act, after its own update holds the run row.
 * `decision`: an ordinary approval of a waiting run. By the owner it accepts the
 * steps the run goes on with; by anybody else it changes nothing.
 */
export async function recordRunConsent(tx: Tx, run: { tenantId: string; runId: string }, actor: string, decision = false): Promise<void> {
  if (!on()) return;
  const where = { id: run.runId, tenantId: run.tenantId };
  const row = await tx.run.findFirst({ where, select: { ownerUserId: true, pipeline: { select: { steps: true } } } });
  if (!row) return;
  const own = row.ownerUserId === actor;
  if (decision && !own) return;
  await tx.run.updateMany({
    where: { ...where, ownerUserId: row.ownerUserId },
    data: { ownerConsentUserId: own ? actor : null, ownerConsentPlanHash: own ? planHash(row.pipeline.steps) : null },
  });
}

/**
 * An owner who edits the plan has seen it: their consent to runs that will load
 * it moves along. A RUNNING job goes on with the old steps and the old consent.
 */
export async function carryPlanConsent(
  tx: Tx, plan: { tenantId: string; pipelineId: string; before: unknown; after: unknown }, actor: string,
): Promise<void> {
  if (!on()) return;
  await tx.run.updateMany({
    where: { tenantId: plan.tenantId, pipelineId: plan.pipelineId, ownerUserId: actor, ownerConsentUserId: actor,
      ownerConsentPlanHash: planHash(plan.before), status: { in: ["PENDING", "PAUSED", "WAITING_APPROVAL"] } },
    data: { ownerConsentPlanHash: planHash(plan.after) },
  });
}
