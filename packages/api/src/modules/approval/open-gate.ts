import { wakeAfterClose } from "../../lib/lock-wake";

// The undecided approvals that hold a run (BRA-P0-05), without site permission
// questions (BRA-474 ONY-06 d): those ask whether an agent may read a site and
// say nothing about the run, so an open or lapsed one never keeps it waiting.

/** Metadata key of the open question of site-permission-request.ts. Written by the server only. */
export const PERMISSION_QUESTION = "scopedPermissionQuestion";

export function isPermissionQuestion(approval: { type?: unknown; metadata?: unknown }) {
  const meta = approval.metadata;
  return approval.type === "INPUT" && !!meta && typeof meta === "object" && !Array.isArray(meta) && PERMISSION_QUESTION in meta;
}

/** Who asked a site question, as stored; undefined for every other approval and when it cannot be read. */
export function permissionAsker(approval: { type?: unknown; metadata?: unknown }): unknown {
  if (!isPermissionQuestion(approval)) return undefined;
  const question = (approval.metadata as Record<string, { authority?: { userId?: unknown } | null } | null>)[PERMISSION_QUESTION];
  return question?.authority?.userId;
}

/** Metadata key of the question run/computer-wait.ts stores. Written by the server only. */
export const COMPUTER_QUESTION = "computerQuestion";

/** Whose computer an open question waits for; undefined for every other approval, null when it cannot be read. */
export function computerOwner(approval: { type?: unknown; metadata?: unknown }): string | null | undefined {
  const meta = approval.metadata;
  if (approval.type !== "INPUT" || !meta || typeof meta !== "object" || Array.isArray(meta) || !(COMPUTER_QUESTION in meta)) return undefined;
  const userId = (meta as Record<string, { userId?: unknown } | null>)[COMPUTER_QUESTION]?.userId;
  return typeof userId === "string" ? userId : null;
}

/**
 * Ids of the run's open INPUT gates, for a query that must check them itself (every
 * other type is known by its type). A positive list on purpose: a site question that
 * appears right after this read is not on it.
 */
export async function openInputGateIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: { approval: { findMany(args: any): PromiseLike<Found[]> } }, tenantId: string, runId: string,
): Promise<string[]> {
  const rows = await client.approval.findMany({
    where: { tenantId, runId, status: "PENDING", type: "INPUT" }, select: { id: true, type: true, metadata: true },
  });
  return rows.filter(row => !isPermissionQuestion(row)).map(row => row.id);
}

/**
 * After approvals were closed (stop, scope stop, expiry, replaced): the run a site
 * question's copy on the phone waits on ends with it, and the phones are woken (lib/lock-wake.ts).
 * Call after the commit, in the tenant's context. Never throws.
 */
export async function endQuestions(tenantId: string, closed: ReadonlyArray<{ type: string; metadata: unknown }>) {
  if (closed.length) wakeAfterClose(tenantId);
  const questions = closed.filter(isPermissionQuestion);
  if (!questions.length) return;
  const { permissionQuestion, withdrawPhoneQuestion } = await import("./site-permission-request");
  for (const row of questions) {
    const question = permissionQuestion(row);
    if (question && question !== "invalid" && question.authority.tenantId === tenantId) await withdrawPhoneQuestion(question);
  }
}

type Found = { id: string; type?: unknown; metadata?: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reader = { approval: { findFirst(args: any): PromiseLike<Found | null> } };

/** True when an approval matching `where` is there that is not a site permission question. */
export async function hasGate(client: Reader, where: Record<string, unknown>): Promise<boolean> {
  const questions: string[] = [];
  for (;;) {
    const found = await client.approval.findFirst({
      where: questions.length ? { ...where, AND: [{ id: { notIn: questions } }] } : where,
      select: { id: true, type: true, metadata: true },
    });
    if (!found) return false;
    // The same row again can only be a client that ignores the filter: still a gate.
    if (!isPermissionQuestion(found) || questions.includes(found.id)) return true;
    questions.push(found.id);
  }
}
