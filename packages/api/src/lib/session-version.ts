/**
 * GUV-02: signing out everywhere (docs/sign-in-security.md).
 *
 * `users.token_version` counts up, and a session carries the number it was issued under in the claim `tv`. Raising
 * the number ends every session of the person at its next request. The number is part of the user row that
 * authMiddleware reads anyway, so the check fails like that read: closed, with 503.
 *
 * OFF unless SIGN_OUT_EVERYWHERE === "true": the number is not stamped, read, compared or raised.
 */
import { prisma } from "./db";
import { runWithTenant } from "./tenant-context";

export const signOutEverywhereEnabled = (): boolean => process.env.SIGN_OUT_EVERYWHERE === "true";

/** The line in the activity log. An answer given before it opens no permission any more (scoped-policy.ts). */
export const SIGNED_OUT_EVERYWHERE = "auth.sign_out_everywhere";

/** A session from before the switch has no number and counts as 0; so does an empty column. */
export const sameSessionVersion = (claim: unknown, stored: number | null | undefined): boolean =>
  (claim === undefined ? 0 : claim) === (stored ?? 0);

/** For the select of a user row whose session is compared. */
export const sessionVersionSelect = (): { tokenVersion?: true } => (signOutEverywhereEnabled() ? { tokenVersion: true } : {});

/** For the data of a user write that ends every session of the person. */
export const endSessionsData = (): { tokenVersion?: { increment: 1 } } =>
  (signOutEverywhereEnabled() ? { tokenVersion: { increment: 1 } } : {});

type SessionOwner = { userId: string; tenantId: string; tokenVersion?: number | null };

/** The row of the caller, but only while the session of the caller is still current. */
export const currentSessionWhere = ({ userId, tenantId, tokenVersion }: SessionOwner) => ({
  id: userId, tenantId, ...(tokenVersion ? { tokenVersion } : { OR: [{ tokenVersion: 0 }, { tokenVersion: null }] }),
});

/**
 * Raises the number, but only while the session of the caller is still current, so a session that was signed out
 * cannot sign out the ones after it. Otherwise nothing changes.
 */
export async function endSessionsOf(owner: SessionOwner): Promise<void> {
  await runWithTenant(owner.tenantId, async () => await prisma.user.updateMany({
    where: currentSessionWhere(owner), data: { tokenVersion: (owner.tokenVersion ?? 0) + 1 },
  }));
}

/** For an open stream, which is authorised once at its start: has its session been signed out since? Switch off: false, no read. */
export async function sessionEnded({ userId, tenantId, tokenVersion }: SessionOwner): Promise<boolean> {
  if (!signOutEverywhereEnabled()) return false;
  const row = await runWithTenant(tenantId, async () =>
    await prisma.user.findFirst({ where: { id: userId, tenantId }, select: { tokenVersion: true } }));
  return !row || !sameSessionVersion(tokenVersion ?? undefined, row.tokenVersion);
}
