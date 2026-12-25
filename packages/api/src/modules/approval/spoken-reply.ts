/**
 * EK4-05: an agent's question answered on its own notification (iPhone, and through it the Apple Watch).
 * The words go to POST /approvals/:id/decide with `reply: true`. That mark makes the route stricter, never wider:
 * it answers a question of a run, and can approve nothing else, whatever the id names.
 * Flag WATCH_REPLY (literal "true"), OFF by default: no reply field on the notification, every `reply` refused.
 */
import { prisma } from "../../lib/db";
import { roleCan } from "../../lib/rbac";
import { isPermissionQuestion } from "./open-gate";

/** The notification category the phone registers its reply field for. */
export const REPLY_CATEGORY = "braavo.question";
/** A person answers only what was read in full: a longer question opens on the phone, as without the flag. */
export const REPLY_QUESTION_MAX = 400;

export const spokenReplyEnabled = (env: NodeJS.ProcessEnv = process.env) => env.WATCH_REPLY === "true";

/**
 * Who gets a question's notification in full and with the reply field: the people who may answer it (`approval:decide`
 * and a member of the run's company). `question` in the link is what makes the field appear. Everyone else, and
 * everyone when this is undefined, gets the short text of before.
 */
export async function questionReply(tenantId: string, runId: string, question: string, approvalId: string) {
  if (!spokenReplyEnabled() || !question.trim() || question.length > REPLY_QUESTION_MAX) return undefined;
  const users = await prisma.user.findMany({
    where: {
      tenantId, role: { in: (["OWNER", "ADMIN", "MEMBER"] as const).filter(role => roleCan(role, "approval:decide")) },
      companyMemberships: { some: { tenantId, company: { tenantId, pipelines: { some: { runs: { some: { id: runId } } } } } } },
    },
    select: { id: true },
  });
  return { userIds: users.map(user => user.id), body: question, link: { question: approvalId } };
}

/** Whether a `reply` may be taken: an answer in words to an open question of a run, and nothing else. */
export function replyAllowed(approval: { type?: unknown; metadata?: unknown }, decision: string, note: string | undefined, ...other: unknown[]): boolean {
  return spokenReplyEnabled() && approval.type === "INPUT" && !isPermissionQuestion(approval) && decision === "APPROVED" &&
    !!note?.trim() && other.every(value => value === undefined);
}
