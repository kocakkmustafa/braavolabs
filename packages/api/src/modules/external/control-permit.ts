/**
 * The single-use proof that a pinned control was approved and spent. Issued only by the two places that spend one:
 * n8n-approval.ts (an agent's request that a person approved) and person-control.ts (a person's own confirmed action).
 */
export interface ControlGrant { userId: string; action: string; targetId: string }

const permits = new WeakMap<object, ControlGrant & { conn: object }>();

export function issuePermit(conn: object, { userId, action, targetId }: ControlGrant): object {
  const permit = {};
  permits.set(permit, { conn, userId, action, targetId });
  return permit;
}

export function spendPermit(permit: object | undefined, conn: object, actor: string, type: string, targetId: string): boolean {
  if (!permit) return false;
  const grant = permits.get(permit);
  permits.delete(permit);
  return grant?.conn === conn && grant.userId === actor && grant.action === type && grant.targetId === targetId;
}
