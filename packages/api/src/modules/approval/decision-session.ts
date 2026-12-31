// ONY-13: where an ordinary yes or no came from. Off unless APPROVAL_SESSION_STAMP is "true".
//
// A decision with a signed proof names its device (decision-client.ts, paired-approval.ts). One without a proof stores who and
// when; this adds the kind of client and a hash of the sign-in, both from what the server knows of the session itself:
//   phone  the sign-in has a phone registered for notifications, or a phone key that is not taken away
//   web    the request was let in by the session cookie, which only the web app uses (the phone app sends its token)
//   null   neither is known, for example a phone without notifications, the desktop or the command line without a proof
// Nothing the client says about itself is read: no field of the body and no header that names a device.
// It is NOT a proof and has columns of its own. Permissions trust decidedChannel and decidedClientId only; never read these
// two to allow something.
import { createHash } from "node:crypto";
import type { Request } from "express";
import type { Prisma } from "@prisma/client";
import { getCookieAccessToken } from "../../lib/authCookies";

type Tx = Pick<Prisma.TransactionClient, "device" | "phoneInstallation">;
export type SessionStamp = { decidedFrom: "phone" | "web" | null; decidedSession: string | null };

export const sessionStampEnabled = (): boolean => process.env.APPROVAL_SESSION_STAMP === "true";

/** The same sign-in gives the same value, another person or workspace never. The id of the sign-in cannot be read from it. */
export const sessionRef = (actor: { tenantId: string; userId: string }, session: string): string =>
  createHash("sha256").update(JSON.stringify(["braavo.approval-session.v1", actor.tenantId, actor.userId, session])).digest("hex");

/** As in middleware/auth.ts: a Bearer token wins, the cookie counts only without one. */
const byCookie = (req: Request): boolean =>
  !req.headers.authorization?.startsWith("Bearer ") && getCookieAccessToken(req) !== null;

/** Read inside the decide transaction. `{}` while the switch is off, so the columns stay as they are. */
export async function sessionStamp(tx: Tx, req: Request): Promise<SessionStamp | Record<never, never>> {
  if (!sessionStampEnabled() || !req.auth) return {};
  const { tenantId, userId, pushSessionId: session } = req.auth;
  const phone = session !== undefined && (
    await tx.device.findFirst({ where: { pushSessionId: session, userId, user: { tenantId }, platform: { in: ["ios", "android"] } }, select: { id: true } }) !== null ||
    await tx.phoneInstallation.findFirst({ where: { pushSession: session, userId, tenantId, revokedAt: null }, select: { installationId: true } }) !== null);
  return {
    decidedFrom: phone ? "phone" : byCookie(req) ? "web" : null,
    decidedSession: session === undefined ? null : sessionRef({ tenantId, userId }, session),
  };
}
