import type { Prisma } from "@prisma/client";
import type { Sight } from "../agent/sight";
import { grantClockIn } from "../approval/grant-clock";
import { COMPUTER_QUESTION } from "../approval/open-gate";
import { proposalPrefix } from "./anchor-run";
import type { Asker } from "./computer-proposal";
import type { AnswerStatus } from "./proposal-end";
import { markerOf, type ProposalMarker } from "./proposal-run";

// BRA-455 BIL-02: the supervisor of a step that may look at an app (docs/computer-look.md, section 6).
// It decides before anything is written. The rules of one loop live in memory: a step that is started
// again has seen nothing. The limits are counted from the committed `pca_` runs, whichever process wrote them.
type Tx = Prisma.TransactionClient;
export const maxLooks = 12;
export const maxActions = 12;
export const maxOpens = 3;
const windowMs = 30 * 60_000;
const looksInARow = 2;

/** What the computer tools of one attempt share. */
export class Turns {
  waiting = false;
  /** Its owner is being asked whether it goes on: nothing more is asked for until then. */
  parked = false;
  ordinal = 0;
  /** This attempt already heard that an earlier one got something done. */
  told = false;
  /** The owner said no to looking on their computer: over for this attempt. */
  blind = false;
  /** OTO-02: this step can stop, wait for its owner and go on (set by the executor). Else an action nobody came for ends as it always did. */
  mayWait = false;
  constructor(readonly sight: Sight | null = null) {}

  mayLook(): AnswerStatus | null {
    if (!this.sight) return "not_allowed";
    if (this.blind) return "look_declined";
    if (!this.sight.sees()) return "cannot_see";
    return this.sight.looks >= looksInARow ? "look_enough" : null;
  }
  /** Without the owner's yes to looking, an action is asked for as before. */
  mayAct(): AnswerStatus | null {
    return !this.sight || this.sight.unused ? null : "look_first";
  }
  looked() { if (this.sight) this.sight.looks += 1; }
  /** Only what may have changed the window uses the look up. */
  acted(status: AnswerStatus) {
    if (status === "done" || status === "sent" || status === "failed" || status === "unknown") this.changed();
  }
  changed() { if (this.sight) { this.sight.unused = false; this.sight.looks = 0; } }
}

/** Every proposal of this run by the step of this name, whichever attempt or row of it asked. A name is unique in the pipeline (canAsk). */
export async function proposalsOf(tx: Tx, asker: Asker, more: Prisma.RunWhereInput = {}) {
  const { tenantId, userId } = asker;
  const runs = (await tx.run.findMany({ where: { ...more, id: { startsWith: proposalPrefix }, tenantId, ownerUserId: userId, pipelineId: asker.pipelineId,
    input: { path: ["computerAction", "parentRunId"], equals: asker.runId } }, select: { id: true, input: true, status: true, startedAt: true } }))
    .flatMap(run => { const marker = markerOf(run.input); return marker ? [{ ...run, marker }] : []; });
  if (!runs.length) return [];
  const same = new Set((await tx.runStep.findMany({ where: { id: { in: [...new Set(runs.map(r => r.marker.parentStepId))] }, runId: asker.runId, name: asker.stepName,
    run: { tenantId, ownerUserId: userId } }, select: { id: true } })).map(s => s.id));
  return runs.filter(r => same.has(r.marker.parentStepId));
}

/** The number of the next look, or null when this step has used up its looks, its actions or its time. Under the owner's lock. */
export async function turnsLeft(tx: Tx, asker: Asker, kind: ProposalMarker["sight"]): Promise<number | null> {
  const all = await proposalsOf(tx, asker);
  const count = all.filter(r => r.marker.sight === kind).length;
  if (count >= (kind === "picture" ? maxLooks : kind === "open" ? maxOpens : maxActions)) return null;
  // The time the step waited for its owner is not its own: after their answer it begins anew. The numbers above count on.
  const answered = (await tx.approval.findFirst({ where: { tenantId: asker.tenantId, runId: asker.runId, type: "INPUT", status: "APPROVED", decidedAt: { not: null },
    metadata: { path: [COMPUTER_QUESTION, "step"], equals: asker.stepName } }, orderBy: { decidedAt: "desc" }, select: { decidedAt: true } }))?.decidedAt?.getTime() ?? 0;
  const first = Math.min(...all.filter(r => r.marker.sight === "picture").map(r => r.startedAt?.getTime() ?? 0).filter(at => at >= answered));
  if (Number.isFinite(first) && (await grantClockIn(tx)).getTime() - first >= windowMs) return null;
  return count + 1;
}
