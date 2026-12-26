import type { Prisma } from "@prisma/client";
import { DEFAULT_GRANT_TTL_MS } from "../approval/exact-action";
import { grantClockIn } from "../approval/grant-clock";
import { approvalsWait } from "../approval/wait-switch";
import { lockRun } from "../run/lock";

// EKP-08 c, OTO-02 (docs/ordered-review.md). A signature is made against the deadline of the run. A run that has none is
// given one for its review, and it is given back when the review is spent. Every value given is in the activity log, so a
// deadline somebody set for the run itself is never taken for ours.
//
// APPROVALS_WAIT: a review waits until its reviewers decide. Ours is then only the time for one signature: whoever's turn
// it is gets a new one with each reading. A deadline of the run itself stays what it is.
type Tx = Prisma.TransactionClient;
type Place = { runId: string; stepIndex: number; deadline: Date | null };

/** How long one reading can be signed. */
export const SIGN_MS = 30 * 60_000;
/** A second reading shortly after keeps the time of the first, so that the first can still be signed. */
const KEEP_MS = 20 * 60_000;
const GIVEN = "orderedReview.timeGiven";

/** Which of these deadlines were given by the server for the review of that step. */
export async function givenDeadlines(tx: Tx, tenantId: string, runIds: string[]): Promise<(place: Place) => boolean> {
  const rows = runIds.length === 0 ? [] : await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: { in: runIds }, action: { in: ["orderedReview.selected", GIVEN] } },
    select: { resourceId: true, details: true } });
  const known = new Set(rows.map(({ resourceId, details }) => {
    const d = details as { stepIndex?: unknown; issuedDeadline?: unknown } | null;
    return JSON.stringify([resourceId, d?.stepIndex, d?.issuedDeadline]);
  }));
  return ({ runId, stepIndex, deadline }) => !!deadline && known.has(JSON.stringify([runId, stepIndex, deadline.toISOString()]));
}

/** Does the review at this step wait without an end? */
export async function reviewWaits(tx: Tx, tenantId: string, place: Place): Promise<boolean> {
  return approvalsWait() && !!place.deadline && (await givenDeadlines(tx, tenantId, [place.runId]))(place);
}

/**
 * Gives a waiting review time to be signed ("read"), to be started after its last signature ("signed"), or to be waited
 * for again after a resume ("parked": only when the last time is over). Nothing changes while the switch is OFF or when
 * the run has a deadline of its own. The caller's transaction decides: a refusal later in it takes the time back.
 */
export async function giveTime(tx: Tx, tenantId: string, runId: string, stepIndex: number, why: "read" | "signed" | "parked") {
  if (!approvalsWait()) return;
  await lockRun(tx, runId, tenantId);
  const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { deadline: true } });
  const deadline = run?.deadline ?? null;
  if (!deadline || !await reviewWaits(tx, tenantId, { runId, stepIndex, deadline })) return;
  const left = deadline.getTime() - (await grantClockIn(tx)).getTime();
  if (why === "read" ? left >= KEEP_MS && left <= SIGN_MS : why === "parked" && left > 0) return;
  const next = new Date(deadline.getTime() - left + (why === "read" ? SIGN_MS : DEFAULT_GRANT_TTL_MS));
  await tx.run.updateMany({ where: { id: runId, tenantId, deadline }, data: { deadline: next } });
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId, action: GIVEN,
    details: { stepIndex, issuedDeadline: next.toISOString() } } });
}
