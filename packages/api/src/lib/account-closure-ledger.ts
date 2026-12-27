/**
 * Which accounts are closed: an append-only ledger in activity_log, the pattern of governance/scope-stop.ts.
 * An `account.closed` row is active until an `account.reopened` row names its id. No table, no order between
 * rows. The rows never say the person's age, only that support closed the account and the case reference.
 */
export const CLOSED_ACTION = "account.closed";
export const REOPENED_ACTION = "account.reopened";

export function accountClosureEnabled(): boolean {
  return process.env.ACCOUNT_CLOSURE === "true";
}

type LedgerRow = { id: string; action: string; resourceId: string | null; details: unknown };
export type LedgerReader = { activityLog: { findMany(args: any): Promise<LedgerRow[]> } };

/** Ids of the closed accounts of a tenant; none, and no read, while the switch is off. */
export async function closedUserIds(db: LedgerReader, tenantId: string): Promise<string[]> {
  return accountClosureEnabled() ? [...(await activeClosures(db, tenantId)).keys()] : [];
}

/** Active closures of one tenant: user id -> id of the closing row. Optionally of one user only. */
export async function activeClosures(db: LedgerReader, tenantId: string, userId?: string): Promise<Map<string, string>> {
  const rows = await db.activityLog.findMany({
    where: {
      tenantId, resource: "user", action: { in: [CLOSED_ACTION, REOPENED_ACTION] },
      ...(userId ? { resourceId: userId } : {}),
    },
    select: { id: true, action: true, resourceId: true, details: true },
  });
  const released = new Set<string>();
  for (const r of rows) {
    const ids = r.action === REOPENED_ACTION ? (r.details as { releases?: unknown } | null)?.releases : undefined;
    if (Array.isArray(ids)) for (const id of ids) released.add(`${r.resourceId}:${String(id)}`);
  }
  const out = new Map<string, string>();
  for (const r of rows) {
    if (r.action === CLOSED_ACTION && r.resourceId && !released.has(`${r.resourceId}:${r.id}`)) out.set(r.resourceId, r.id);
  }
  return out;
}
