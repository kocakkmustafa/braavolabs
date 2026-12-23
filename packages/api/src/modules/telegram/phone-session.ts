import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import type { Scope } from "../device-pairing/contract";
import type { TelegramJobAuthority } from "./jobs";

/** A slower check starts nothing: what is left must be enough for jobs/start (MIN_START_MS). */
export const PHONE_CHECK_MS = 7_000;

// pairing_sessions are invisible to the runtime role, so liveness is read
// through the pairing executor, on its own connection. The caller must already
// hold the user row FOR SHARE (currentOwner): every revocation (logout, a new
// password) locks or updates that row first, so once this read finds the
// session live it stays unrevoked until the caller's transaction ends. Only its
// expiry can still pass. No session lock here: it would add nothing to that.
export async function livePhoneSession(transaction: AuthorityTransaction, actor: Scope): Promise<boolean> {
  return await phoneSessionLeft(transaction, actor) > 0;
}

/** Milliseconds until the live phone session expires; 0 when it is not live. */
export async function phoneSessionLeft(transaction: AuthorityTransaction, actor: Scope): Promise<number> {
  if (currentTenantId() !== actor.tenantId) return 0;
  return transaction(async tx => {
    const now = await grantClockIn(tx);
    const session = await tx.pairingSession.findFirst({
      where: { id: actor.sessionId, tenantId: actor.tenantId, userId: actor.userId, side: "phone",
        revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now } },
      select: { expiresAt: true },
    });
    return session ? session.expiresAt.getTime() - now.getTime() : 0;
  });
}

/**
 * Whether the phone session that made a link was not ended by a sign-out, a new password or a
 * closed account. Unlike the session itself, the link outlives its five minutes, so expiry is
 * not looked at. A missing row does not stand.
 */
export async function linkStands(transaction: AuthorityTransaction, maker: Scope): Promise<boolean> {
  if (currentTenantId() !== maker.tenantId) return false;
  return transaction(async tx => Boolean(await tx.pairingSession.findFirst({
    where: { id: maker.sessionId, tenantId: maker.tenantId, userId: maker.userId, side: "phone", revokedAt: null },
    select: { id: true },
  })));
}

// The `start` of a TelegramJobAuthority: a consent given by a phone that has
// since signed out or changed its password starts nothing. `phone` is the session
// that confirms now; the link names the one that made it. If either cannot be
// checked in time, nothing was started, so the answer is a refusal, not ambiguous.
export function startWithLivePhone(
  transaction: AuthorityTransaction, phone: Scope, start: TelegramJobAuthority["start"],
): TelegramJobAuthority["start"] {
  return async (maker, body) => {
    const began = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>(done => { timer = setTimeout(done, PHONE_CHECK_MS, false); });
    const live = maker.userId === phone.userId && maker.tenantId === phone.tenantId &&
      await Promise.race([late, Promise.all([livePhoneSession(transaction, phone), linkStands(transaction, maker)])
        .then(ok => ok.every(Boolean), () => false)]);
    clearTimeout(timer);
    return live && Date.now() - began <= PHONE_CHECK_MS ? start(phone, body) : 403;
  };
}
