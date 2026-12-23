/**
 * Closed accounts: the state, and what it means for a request, a sign-in and a run.
 *
 * Support closes the account of a person who is under 18 (docs/runbooks/account-closure.md). A closed
 * account keeps its data and two rights only: download the own data and delete the account. Everything
 * else is refused, and work the person started stops.
 *
 * State: account-closure-ledger.ts. What a closed person gets at sign-in: account-closure-pass.ts.
 *
 * OFF unless ACCOUNT_CLOSURE === "true": no read happens and nothing changes. Do not switch it off again
 * while closed accounts exist: they would be open until it is on.
 */
import type { Prisma } from "@prisma/client";
import type { Response, RequestHandler } from "express";
import { prisma } from "./db";
import { accountClosureEnabled, activeClosures } from "./account-closure-ledger";

export * from "./account-closure-ledger";

/** Token type of the short pass a closed person gets instead of a session. */
export const CLOSED_TOKEN_TYPE = "closed_account";

export async function isAccountClosed(tenantId: string, userId: string): Promise<boolean> {
  if (!accountClosureEnabled()) return false;
  return (await activeClosures(prisma, tenantId, userId)).has(userId);
}

/**
 * For a transaction that is about to give something to a person: true while the account is open, and it then stays
 * open until this transaction ends, because a closing waits for the lock. The tenant row comes first, in the order
 * the closing locks them: the caller's activity_log row needs it too, and the other way round both would wait for
 * each other. False when the account is closed or gone. Switch off: true, without a lock or a read.
 */
export async function holdAccountOpen(tx: Prisma.TransactionClient, tenantId: string, userId: string): Promise<boolean> {
  if (!accountClosureEnabled()) return true;
  await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR KEY SHARE`;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${userId} AND tenant_id = ${tenantId} FOR SHARE`;
  // A statement of its own after the lock, so it sees a closing that committed while this one waited.
  return rows.length === 1 && !(await activeClosures(tx, tenantId, userId)).has(userId);
}

/**
 * Does a closed account stop this work? Yes when the person who started it is closed, or when nobody in the
 * workspace is open any more. Returns the id of the closing row. Work of other members is never stopped.
 */
export async function closureOfWork(tenantId: string, ownerUserId?: string | null): Promise<string | null> {
  if (!accountClosureEnabled()) return null;
  const closed = await activeClosures(prisma, tenantId);
  if (!closed.size) return null;
  const own = ownerUserId ? closed.get(ownerUserId) : undefined;
  if (own) return own;
  const open = await prisma.user.count({ where: { tenantId, id: { notIn: [...closed.keys()] } } });
  return open === 0 ? [...closed.values()][0] : null;
}

/**
 * Name the routes of a router that stay open to a closed account, as "METHOD /exact/path". Mount it BEFORE
 * authMiddleware. Any other spelling of the path stays closed.
 */
export function closedAccountMay(...routes: string[]): RequestHandler<any, any, any, any> {
  return function closedAccountMayMiddleware(req, res, next) {
    if (routes.includes(`${req.method} ${req.path}`)) res.locals.closedAccountMay = true;
    next();
  };
}

export function routeOpenToClosedAccount(res: Response): boolean {
  return res.locals?.closedAccountMay === true;
}
