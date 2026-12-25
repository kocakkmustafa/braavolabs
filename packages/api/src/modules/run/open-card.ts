import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { ResumeClaimError } from "../agent/resume-claim";
import { currentRunOwner } from "./owner-context";
import { ownsRunIn } from "./run-owner";
import { transitionRun } from "./transition";

type Tx = Prisma.TransactionClient;

/**
 * A card that asks a person and the run that waits for it appear in ONE transaction. A card that is visible before the run waits could be
 * decided in between, and the run would then wait with nothing open; a worker that lost the run could leave a card nobody expects.
 * Only a run that is RUNNING, or already waits for the card of a parallel call, may ask: a /stop that landed while the model call was in
 * flight stays a stop, and "approve" cannot revive it. Null: the run may not ask, and no card was made.
 * A worker that lost the run gets the error of a lost run.
 * `inside` runs with the run locked; it makes the card, or finds the open one that asks the same.
 */
export function openCard<T>(runId: string, tenantId: string, inside: (tx: Tx) => Promise<T>): Promise<T | null> {
  return tenantTx(async (tx) => {
    if (!await ownsRunIn(tx, runId)) throw new ResumeClaimError(true);
    if (await waitIn(tx, runId, tenantId)) return inside(tx);
    logger.warn({ runId }, "Approval gate: run could not enter WAITING_APPROVAL — no approval was made");
    return null;
  });
}

/** The same step for a transaction of the caller's own. The run stays locked until it ends. */
export async function waitIn(tx: Tx, runId: string, tenantId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const o = await transitionRun(tx, runId, "NEEDS_APPROVAL", { tenantId, legacyUnchecked: true, onlyIfStatus: ["RUNNING", "WAITING_APPROVAL"] });
    if (o.ok && !o.noop) return true;
    // A parallel step moved the run between the read and the write: read once more by the same guard.
    if (!o.ok && o.reason === "lost_race") continue;
    if (!o.ok) return false;
    // It waits already, so nothing was written and nothing is locked: the answer to the other card may set it going at this moment.
    const fence = currentRunOwner(runId)?.fence ?? null;
    const rows = await tx.$queryRaw<unknown[]>`
      SELECT r.id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
      WHERE r.id = ${runId} AND c.tenant_id = ${tenantId} AND r.status = 'WAITING_APPROVAL'
        AND (${fence}::bigint IS NULL OR r.owner_fence = ${fence}::bigint) FOR NO KEY UPDATE OF r`;
    if (rows.length === 1) return true;
  }
  return false;
}
