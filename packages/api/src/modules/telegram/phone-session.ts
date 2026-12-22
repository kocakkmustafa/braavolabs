import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import type { Scope } from "../device-pairing/contract";
import type { TelegramJobAuthority } from "./jobs";

// pairing_sessions are invisible to the runtime role, so liveness is read
// through the pairing executor, on its own connection. The caller must already
// hold the user row FOR SHARE (currentOwner): every revocation (logout, a new
// password) locks or updates that row first, so once this read finds the
// session live it stays unrevoked until the caller's transaction ends. Only its
// expiry can still pass. No session lock here: it would add nothing to that.
export async function livePhoneSession(transaction: AuthorityTransaction, actor: Scope): Promise<boolean> {
  if (currentTenantId() !== actor.tenantId) return false;
  return transaction(async tx => {
    const now = await grantClockIn(tx);
    return Boolean(await tx.pairingSession.findFirst({
      where: { id: actor.sessionId, tenantId: actor.tenantId, userId: actor.userId, side: "phone",
        revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now } },
      select: { id: true },
    }));
  });
}

// The `start` of a TelegramJobAuthority: a consent given by a phone that has
// since signed out or changed its password starts nothing. If that cannot be
// checked, nothing was started either, so the answer is a refusal, not ambiguous.
export function startWithLivePhone(
  transaction: AuthorityTransaction, start: TelegramJobAuthority["start"],
): TelegramJobAuthority["start"] {
  return async (actor, body) => await livePhoneSession(transaction, actor).catch(() => false) ? start(actor, body) : 403;
}
