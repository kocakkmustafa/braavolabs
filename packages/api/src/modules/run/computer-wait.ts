import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { notificationText } from "../../lib/notificationCopy";
import { publishRunEvent } from "../../lib/runEvents";
import { notifyUser } from "../../services/push";
import type { NobodyThere } from "../agent/own-tool";
import { ResumeClaimError } from "../agent/resume-claim";
import { COMPUTER_QUESTION } from "../approval/open-gate";
import { waitingColumns } from "../approval/wait-switch";
import { openCard } from "./open-card";

/**
 * OTO-02 (APPROVALS_WAIT): an agent wanted something on its owner's computer and nobody was there. That action is over and holds
 * nothing. Its owner gets an ordinary question that waits on the run of the agent; the step stops and goes on after the answer.
 * The answer allows nothing: the agent looks again and proposes anew, and the owner signs what is there then.
 * The card does not say which app it was about: other people of the company can read it. Its language is that of the owner's device.
 * Returns the id of the card, or null when the run may not ask any more or the card could not be stored: the agent then hears the plain answer.
 */
export async function askOwner(context: { tenantId: string; runId?: string; runStepId?: string }, toolName: string, nobody: NobodyThere): Promise<string | null> {
  const { runId, tenantId } = context;
  const { userId, stepName } = nobody;
  let card: { id: string } | null;
  let question: string;
  try {
    if (!runId) throw new Error("no run");
    const device = await prisma.device.findFirst({ where: { userId, user: { tenantId } }, orderBy: { lastSeenAt: "desc" }, select: { locale: true } });
    question = notificationText(device?.locale, "push.computerWaitsBody");
    card = await openCard(runId, tenantId, async tx => {
      const made = await tx.approval.create({ data: { runId, tenantId, ...waitingColumns(), type: "INPUT", status: "PENDING", description: question,
        metadata: { toolName, question, [COMPUTER_QUESTION]: { tenantId, userId, step: stepName } } as Prisma.InputJsonObject } });
      await tx.activityLog.create({ data: { tenantId, actor: "system", action: "input.requested", resource: "run", resourceId: runId,
        details: { approvalId: made.id, toolName } } });
      return made;
    });
    if (!card) throw new Error("the run does not wait");
  } catch (err) {
    nobody.notAsked();
    // A worker that lost the run writes nothing more.
    if (err instanceof ResumeClaimError) throw err;
    logger.warn({ runId, toolName, err }, "computer action: its owner could not be asked");
    return null;
  }
  // The card stands. What follows only tells of it.
  try {
    await publishRunEvent(runId, { type: "INPUT_REQUESTED", interruptId: card.id, stepId: context.runStepId, question });
    // Only the owner can answer it, so only the owner is told.
    await notifyUser(userId, "approval", { title: "Your computer is needed", body: question,
      localized: { title: "push.computerWaitsTitle", body: "push.computerWaitsBody" }, data: { kind: "run", id: runId } });
  } catch (err) {
    logger.warn({ runId, approvalId: card.id, err }, "computer action: the waiting question was not announced");
  }
  return card.id;
}
