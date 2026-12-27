/**
 * SH-RIGHTS2 (decided 2026-12-27): a yes falls with the right to give it. Whoever approved must still be allowed to when the
 * yes is USED: a member of the workspace of the run, with the role that decides, the account open, and the key the yes was
 * signed with not taken away. Otherwise the action is not done and the question is asked again of those who may answer.
 *
 * The check is part of `consumeGrant` (exact-action.ts) and of `spendControl` (external/n8n-approval.ts). A paired decision
 * (`p16_`) has the same check in the database (consume_execution_grant). The yes itself is closed together with the card that
 * asks again, in one transaction: a worker that stops in between finds the same state and asks then.
 */
import type { Prisma, UserRole } from "@prisma/client";
import { accountClosureEnabled, activeClosures, type LedgerReader } from "../../lib/account-closure-ledger";
import { roleCan } from "../../lib/rbac";
import { runWithTenant } from "../../lib/tenant-context";

/** The mark of the new card (`metadata.askedAgain`); the clients say it in words. */
export const RIGHT_LOST = "approver_right_lost";
/** `metadata.closedBy` of the yes that fell. */
export const CLOSED_RIGHT_LOST = "system:right_lost";

/** Who said yes and with what, as stored on the approval. */
export interface Decided {
  decidedBy?: string | null;
  decidedAt?: Date | null;
  decidedChannel?: string | null;
  decidedClientId?: string | null;
}

const DECIDERS = (["OWNER", "ADMIN", "MEMBER"] as const satisfies readonly UserRole[]).filter((role) => roleCan(role, "approval:decide"));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Finds = { findFirst(args: any): PromiseLike<object | null> };
/** What the check reads: the shared client, a tenant transaction and a test stand-in all fit. */
export interface RightReader extends LedgerReader {
  user: Finds;
  deviceCredential: Finds;
  watchCredential: Finds;
  executorCredential: Finds;
}

/**
 * True while the person who decided `row` may still decide for this run. Nobody named (a deleted account) or an unknown channel: false.
 * Read in the workspace of the run: the worker names none, and the database shows the keys of devices only to their own workspace.
 */
export const deciderStands = (db: RightReader, row: Decided, run: { tenantId: string; runId: string }): Promise<boolean> =>
  runWithTenant(run.tenantId, () => stands(db, row, run));

async function stands(db: RightReader, row: Decided, { tenantId, runId }: { tenantId: string; runId: string }): Promise<boolean> {
  const { decidedBy: userId, decidedAt, decidedChannel: channel, decidedClientId: client } = row;
  if (!userId) return false;
  const person = await db.user.findFirst({
    where: { id: userId, tenantId, role: { in: DECIDERS },
      companyMemberships: { some: { tenantId, company: { tenantId, pipelines: { some: { runs: { some: { id: runId } } } } } } } },
    select: { id: true },
  });
  if (!person) return false;
  if (accountClosureEnabled() && (await activeClosures(db, tenantId, userId)).has(userId)) return false;
  if (!channel) return true; // signed in, no key of a device
  // The key as it was at the time of the yes: a device that was set up again has another one.
  return !!decidedAt && keyStands(db, { tenantId, userId }, { channel, client, enrolledBy: decidedAt });
}

/** The id of a computer is a uuid column: anything else is no key, not a database error. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** True while the key of this person's device is not taken away. Also asked each time a stored site permission is used (scoped-policy.ts). */
export async function keyStands(db: Omit<RightReader, "user" | keyof LedgerReader>, { tenantId, userId }: { tenantId: string; userId: string },
  { channel, client, enrolledBy }: { channel: string; client: string | null | undefined; enrolledBy: Date }): Promise<boolean> {
  if (!client) return false;
  const key = { tenantId, userId, revokedAt: null, enrolledAt: { lte: enrolledBy } };
  switch (channel) {
    case "phone": return !!await db.deviceCredential.findFirst({ where: { ...key, deviceId: client }, select: { publicKey: true } });
    case "watch": return !!await db.watchCredential.findFirst({ where: { ...key, deviceId: client }, select: { publicKey: true } });
    case "desktop":
    case "cli": return UUID.test(client) && !!await db.executorCredential.findFirst({ where: { ...key, computerId: client }, select: { computerId: true } });
    default: return false;
  }
}

/** Ends the approvals whose yes fell, for good: the right may come back, that yes does not. Call it where the new card is made. */
export async function closeFallen(tx: Pick<Prisma.TransactionClient, "approval" | "activityLog">,
  { tenantId, runId }: { tenantId: string; runId: string }, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const where = { id, tenantId, runId, status: "APPROVED" as const, consumedAt: null };
    const row = await tx.approval.findFirst({ where, select: { metadata: true } });
    if (!row) continue;
    const metadata = { ...(row.metadata ?? {}) as Prisma.InputJsonObject, closedBy: CLOSED_RIGHT_LOST };
    const { count } = await tx.approval.updateMany({ where, data: { status: "EXPIRED", metadata } });
    if (count === 1) await tx.activityLog.create({ data: { tenantId, actor: "system", action: "approval.right_lost",
      resource: "approval", resourceId: id, details: { runId } } });
  }
}

/** What the metadata of the new card gets: why, and instead of which ones. */
export const askedAgainMark = (fallen: readonly string[] | undefined): { askedAgain?: string; insteadOf?: string[] } =>
  fallen?.length ? { askedAgain: RIGHT_LOST, insteadOf: [...fallen] } : {};

/** Is this an approval whose yes fell? The question went on as another card. */
export const yesFell = (a: { status: unknown; metadata?: unknown }): boolean =>
  a.status === "EXPIRED" && !!a.metadata && typeof a.metadata === "object" && (a.metadata as { closedBy?: unknown }).closedBy === CLOSED_RIGHT_LOST;
