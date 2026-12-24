/** GUV-02: a person ends all their sessions. What ends and what stays: docs/sign-in-security.md. */
import type { AuthPayload } from "../../middleware/auth";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { currentSessionWhere } from "../../lib/session-version";
import { AppError } from "../../middleware/error";
import { grantClockIn } from "../approval/grant-clock";
import { holdTenant } from "../telegram/ownership";
import { refreshKeysOf, revokeAllRefreshTokens } from "./auth.service";

export async function signOutEverywhere(session: AuthPayload): Promise<void> {
  const { userId, tenantId } = session;
  // Read before the number goes up: a sign-in that comes after it keeps its key.
  const keys = await refreshKeysOf(userId).catch(() => null);
  // One transaction: once the number is up nothing below can be asked for again with this session.
  await tenantTx(async (tx) => {
    // The tenant before the person, as a closure does: the log line below needs the tenant row too.
    await holdTenant(tx, tenantId);
    // The second counter ends what may have been given from the lost device: standing permissions, connector bindings,
    // and every question or answer that is still open.
    const raised = await tx.user.updateMany({
      where: currentSessionWhere(session),
      data: { tokenVersion: (session.tokenVersion ?? 0) + 1, authorityVersion: { increment: 1 } },
    });
    // Another sign-out came first: this session is over and may not end the ones after it.
    if (raised.count !== 1) throw new AppError(401, "Invalid or expired token");
    // Notifications and sealed relay logins hang on these rows, not on a token.
    await tx.pushSession.deleteMany({ where: { tenantId, userId } });
    await tx.device.deleteMany({ where: { userId, user: { tenantId } } });
    // A linked chat hangs on a pairing session, which is ended below and could fail: the link itself ends here.
    await tx.telegramLink.updateMany({ where: { tenantId, userId, revokedAt: null }, data: { revokedAt: new Date() } });
    // They match no more. This takes them off the person's list as well.
    await tx.scopedPermission.updateMany({ where: { tenantId, userId, revokedAt: null }, data: { revokedAt: await grantClockIn(tx) } });
    await tx.activityLog.create({
      data: { tenantId, actor: userId, action: "auth.sign_out_everywhere", resource: "user", resourceId: userId },
    });
  });
  // The sessions are over already. This clears their keys and ends the pairing sessions.
  try {
    if (!await revokeAllRefreshTokens(userId, keys)) logger.warn("sign-out everywhere: refresh keys left to expire");
  } catch (err) {
    logger.error({ err }, "sign-out everywhere: pairing sessions left to expire");
  }
}
