/** GUV-02: a person ends all their sessions. What ends and what stays: docs/sign-in-security.md. */
import type { AuthPayload } from "../../middleware/auth";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { endSessionsData } from "../../lib/session-version";
import { revokeAllRefreshTokens } from "./auth.service";

export async function signOutEverywhere({ userId, tenantId }: AuthPayload): Promise<void> {
  // One transaction: once the number is up nothing below can be asked for again with this session.
  await tenantTx(async (tx) => {
    await tx.user.updateMany({ where: { id: userId, tenantId }, data: endSessionsData() });
    // Notifications and sealed relay logins hang on these rows, not on a token.
    await tx.pushSession.deleteMany({ where: { tenantId, userId } });
    await tx.device.deleteMany({ where: { userId, user: { tenantId } } });
    await tx.activityLog.create({
      data: { tenantId, actor: userId, action: "auth.sign_out_everywhere", resource: "user", resourceId: userId },
    });
  });
  // The sessions are over already. This clears their keys and ends the pairing sessions, and with them a linked chat.
  try {
    if (!await revokeAllRefreshTokens(userId)) logger.warn("sign-out everywhere: refresh keys left to expire");
  } catch (err) {
    logger.error({ err }, "sign-out everywhere: pairing sessions left to expire");
  }
}
