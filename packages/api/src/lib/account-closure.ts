/**
 * Closed accounts: the state, and what it means for a request, a sign-in and a run.
 *
 * Support closes the account of a person who is under 18 (docs/runbooks/account-closure.md). A closed
 * account keeps its data and two rights only: download the own data and delete the account. Everything
 * else is refused, and work the person started stops.
 *
 * State is an append-only ledger in activity_log, the pattern of governance/scope-stop.ts: an
 * `account.closed` row is active until an `account.reopened` row names its id. No table, no order between
 * rows. The rows never say the person's age, only that support closed the account and the case reference.
 *
 * OFF unless ACCOUNT_CLOSURE === "true": no read happens and nothing changes. Do not switch it off again
 * while closed accounts exist: they would be open until it is on.
 */
import jwt from "jsonwebtoken";
import type { Response, RequestHandler } from "express";
import { env } from "../config/env";
import { prisma } from "./db";
import { AppError } from "../middleware/error";
import { ACCOUNT_CLOSED, accountClosedMessage } from "./account-closure-copy";

export const CLOSED_ACTION = "account.closed";
export const REOPENED_ACTION = "account.reopened";

/** Token type of the short pass a closed person gets instead of a session. */
export const CLOSED_TOKEN_TYPE = "closed_account";
const CLOSED_TOKEN_TTL = "30m";

export function accountClosureEnabled(): boolean {
  return process.env.ACCOUNT_CLOSURE === "true";
}

type LedgerRow = { id: string; action: string; resourceId: string | null; details: unknown };
type LedgerReader = { activityLog: { findMany(args: any): Promise<LedgerRow[]> } };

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

export async function isAccountClosed(tenantId: string, userId: string): Promise<boolean> {
  if (!accountClosureEnabled()) return false;
  return (await activeClosures(prisma, tenantId, userId)).has(userId);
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

/** 403 with a stable code. The error handler puts the sentence into the language of the request. */
export function accountClosedError(closedAccountToken?: string): AppError {
  return new AppError(403, accountClosedMessage("en"), closedAccountToken ? { closedAccountToken } : undefined, ACCOUNT_CLOSED);
}

/** The pass inside an ACCOUNT_CLOSED refusal, or null for any other error. */
export function closedAccountTokenOf(err: unknown): string | null {
  if (!(err instanceof AppError) || err.code !== ACCOUNT_CLOSED) return null;
  const token = (err.details as { closedAccountToken?: unknown } | undefined)?.closedAccountToken;
  return typeof token === "string" ? token : null;
}

/**
 * Called where a session would be issued, so after the person proved who they are. A closed account gets no
 * session; the refusal carries a short pass that opens only the routes marked with `closedAccountMay`.
 */
export async function refuseSessionOfClosedAccount(user: { userId: string; tenantId: string; role: string }): Promise<void> {
  if (!await isAccountClosed(user.tenantId, user.userId)) return;
  throw accountClosedError(jwt.sign(
    { userId: user.userId, tenantId: user.tenantId, role: user.role, typ: CLOSED_TOKEN_TYPE },
    env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: CLOSED_TOKEN_TTL },
  ));
}

/** Mark a route that stays open to a closed account. Mount it BEFORE authMiddleware, on the exact path. */
export const closedAccountMay: RequestHandler<any, any, any, any> = function closedAccountMay(_req, res, next) {
  res.locals.closedAccountMay = true;
  next();
};

export function routeOpenToClosedAccount(res: Response): boolean {
  return res.locals?.closedAccountMay === true;
}
