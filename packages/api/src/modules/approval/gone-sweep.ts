/**
 * OTO-02, switch APPROVALS_WAIT: the hourly look at the cards that wait (expiry-cron.ts). None is closed for its age.
 * A waiting card from before the switch loses its old end, and one whose matter is gone is closed with the reason: nobody could
 * say yes to it any more (goneReason in open-ended.ts).
 */
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { OUTSIDE_ASK } from "../external/outside-ask-text";
import { closeOpenApprovals, type ClosedApproval } from "../governance/scope-stop";
import { lockOpenCards, signedAndNotSent } from "../run/ended-cards";
import { lockRun } from "../run/lock";
import { transitionRun } from "../run/transition";
import { grantClockIn } from "./grant-clock";
import { goneReason, mayWait, readWaiting, takenOver, type Blocked } from "./open-ended";
import { COMPUTER_QUESTION, endQuestions, isPermissionQuestion, PERMISSION_QUESTION } from "./open-gate";
import { closeLeftQuestion } from "./site-question-open";

const PAGE = 200;

/** Only what can need a change: a question or a tool call of a run that still lives has nothing that could be gone, except the owner of a computer
 *  and the computer that asked for a site. */
const candidates: Prisma.ApprovalWhereInput = {
  status: "PENDING", id: { not: { startsWith: "p16_" } },
  OR: [
    { openEnded: false },
    { run: { status: { in: ["CANCELLED", "COMPLETED", "FAILED"] } } },
    { run: { pipeline: { company: { status: "ARCHIVED" } } } },
    { type: { in: ["HANDOFF", "EXTERNAL_CONTROL", OUTSIDE_ASK] } },
    { metadata: { path: ["gate"], equals: "step" } },
    { metadata: { path: [COMPUTER_QUESTION, "step"], string_starts_with: "" } },
    { metadata: { path: [PERMISSION_QUESTION, "authority", "userId"], string_starts_with: "" } },
  ],
};

/** Call it system-scoped; `only`: these tenants. Returns what it did; a card that fails is left for the next hour and stops nothing else. */
export async function sweepWaitingCards(only?: string[]): Promise<{ taken: number; closed: number; failed: number }> {
  const done = { taken: 0, closed: 0, failed: 0 };
  let after = "";
  for (;;) {
    const page = await prisma.approval.findMany({
      where: { AND: [candidates, { id: { gt: after } }, ...(only ? [{ run: { pipeline: { company: { tenantId: { in: only } } } } }] : [])] },
      select: { id: true, runId: true, type: true, metadata: true, openEnded: true, run: { select: { pipeline: { select: { company: { select: { tenantId: true } } } } } } },
      orderBy: { id: "asc" }, take: PAGE,
    });
    for (const card of page) {
      const { tenantId } = card.run.pipeline.company;
      if (isPermissionQuestion(card) && card.openEnded) {
        // A site question ends with its run too, and holds none.
        await runWithTenant(tenantId, () => closeLeftQuestion(tenantId, card.id)).then(closed => { if (closed) done.closed += 1; }, (err) => {
          done.failed += 1;
          logger.error({ approvalId: card.id, runId: card.runId, err }, "Looking at a waiting site question failed");
        });
        continue;
      }
      if (!mayWait(card)) continue;
      try {
        await runWithTenant(tenantId, async () => {
          const r = await tenantTx((tx) => lookAt(tx, tenantId, card.id, card.runId));
          if (r.taken) done.taken += 1;
          if (r.gone) done.closed += 1;
          // The card itself and what ended with it: one wake of the phones (open-gate.ts).
          await endQuestions(tenantId, r.gone ? [card, ...r.siblings] : r.siblings);
        });
      } catch (err) {
        done.failed += 1;
        logger.error({ approvalId: card.id, runId: card.runId, err }, "Looking at a waiting approval failed");
      }
    }
    if (page.length < PAGE) return done;
    after = page[page.length - 1]!.id;
  }
}

/** One card, read again under the locks of every decision: the approvals of the run, then the run. */
async function lookAt(tx: Prisma.TransactionClient, tenantId: string, id: string, runId: string):
  Promise<{ taken?: true; gone?: Blocked; siblings: ClosedApproval[] }> {
  await lockOpenCards(tx, tenantId, runId);
  await lockRun(tx, runId, tenantId);
  const row = await readWaiting(tx, tenantId, id);
  const now = await grantClockIn(tx);
  // Decided meanwhile, or over by the time its own program set: the old rule closes that one.
  if (row?.status !== "PENDING" || (row.type === OUTSIDE_ASK && row.expiresAt && row.expiresAt <= now)) return { siblings: [] };
  const mine = { id, runId, status: "PENDING" as const, run: { pipeline: { company: { tenantId } } } };
  const log = (action: string, details: Prisma.InputJsonObject) => tx.activityLog.create({
    data: { tenantId, actor: "system", action, resource: "approval", resourceId: id, details: { runId, type: row.type, ...details } } });
  const gone = await goneReason(tx, tenantId, row);
  if (!gone) {
    if (row.openEnded) return { siblings: [] };
    const { count } = await tx.approval.updateMany({ where: { ...mine, openEnded: false }, data: takenOver(row) });
    if (!count) return { siblings: [] };
    await log("approval.waits", {});
    return { taken: true, siblings: [] };
  }
  // A paused run is somebody's to start again. Not so the one whose step needs the computer of a person who is gone: it would only
  // stand there, or come back to a question nobody can answer.
  const ends = row.type !== "HANDOFF" && (row.run.status === "WAITING_APPROVAL" || (gone === "owner_gone" && row.run.status === "PAUSED"));
  // An order of this run was signed and goes out in a moment: closing the run now would drop it. The next hour looks again.
  if (ends && await signedAndNotSent(tx, tenantId, runId)) return { siblings: [] };
  const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata as Prisma.InputJsonObject : {};
  const { count } = await tx.approval.updateMany({ where: mine,
    data: { status: "REJECTED", decidedAt: now, metadata: { ...metadata, closedBy: "system:gone", gone } } });
  if (!count) return { siblings: [] };
  // A run that waits for this alone would wait for ever. What else it asks for ends with it. An offer to take over never held it.
  let siblings: ClosedApproval[] = [];
  let runCancelled = false;
  if (ends) {
    siblings = await closeOpenApprovals(tx, tenantId, runId);
    const o = await transitionRun(tx, runId, "CANCELLED", { tenantId, extra: { completedAt: now }, legacyUnchecked: true, onlyIfStatus: ["WAITING_APPROVAL", "PAUSED"] });
    if (!o.ok) throw new Error("The run moved while its approval was closed"); // both locked: cannot happen; nothing half done
    runCancelled = true;
  }
  await log("approval.gone", { reason: gone, runCancelled });
  return { gone, siblings };
}
