/** GUV-02: a person ends all their sessions. What ends and what stays: docs/sign-in-security.md. */
import type { AuthPayload } from "../../middleware/auth";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { currentSessionWhere, SIGNED_OUT_EVERYWHERE } from "../../lib/session-version";
import { AppError } from "../../middleware/error";
import { grantClockIn } from "../approval/grant-clock";
import { refreshKeysOf, revokeAllRefreshTokens } from "./auth.service";

export async function signOutEverywhere(session: AuthPayload): Promise<void> {
  const { userId, tenantId } = session;
  // Read before the number goes up: a sign-in that comes after it keeps its key.
  const keys = await refreshKeysOf(userId).catch(() => null);
  // One transaction: once the number is up nothing below can be asked for again with this session.
  await tenantTx(async (tx) => {
    const raised = await tx.user.updateMany({
      where: currentSessionWhere(session), data: { tokenVersion: (session.tokenVersion ?? 0) + 1 },
    });
    // Another sign-out came first: this session is over and may not end the ones after it.
    if (raised.count !== 1) throw new AppError(401, "Invalid or expired token");
    // Notifications and sealed relay logins hang on these rows, not on a token.
    await tx.pushSession.deleteMany({ where: { tenantId, userId } });
    await tx.device.deleteMany({ where: { userId, user: { tenantId } } });
    // A linked chat hangs on a pairing session, which is ended below and could fail: the link itself ends here.
    await tx.telegramLink.updateMany({ where: { tenantId, userId, revokedAt: null }, data: { revokedAt: new Date() } });
    // A standing permission may have been given from the device that was lost. Connector bindings stay: no device gives
    // them, and each call still asks.
    const now = await grantClockIn(tx);
    await tx.scopedPermission.updateMany({ where: { tenantId, userId, revokedAt: null }, data: { revokedAt: now } });
    await tx.activityLog.create({
      data: { tenantId, actor: userId, action: SIGNED_OUT_EVERYWHERE, resource: "user", resourceId: userId, createdAt: now },
    });
  });
  // The sessions are over already. This clears their keys and ends the pairing sessions.
  try {
    if (!await revokeAllRefreshTokens(userId, keys)) logger.warn("sign-out everywhere: refresh keys left to expire");
  } catch (err) {
    logger.error({ err }, "sign-out everywhere: pairing sessions left to expire");
  }
}
