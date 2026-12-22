// The undecided approvals that hold a run (BRA-P0-05), without site permission
// questions (BRA-474 ONY-06 d): those ask whether an agent may read a site and
// say nothing about the run, so an open or lapsed one never keeps it waiting.

/** Metadata key of the open question of site-permission-request.ts. Written by the server only. */
export const PERMISSION_QUESTION = "scopedPermissionQuestion";

export function isPermissionQuestion(approval: { type?: unknown; metadata?: unknown }) {
  const meta = approval.metadata;
  return approval.type === "INPUT" && !!meta && typeof meta === "object" && !Array.isArray(meta) && PERMISSION_QUESTION in meta;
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
