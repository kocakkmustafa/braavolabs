import { requirePairingActor, type AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import type { Scope } from "./contract";
import { fingerprint, proveSchema, reviewSchema } from "./delegation-contract";

const input = reviewSchema.extend({ intentId: proveSchema.shape.intentId });
const denied = { status: 403, body: { error: "denied" } } as const;

// The account's device inventory says nothing about the original sessions.
// Only their owner can confirm this specific, completed delegation. This
// readback is a point-in-time observation, never a grant for a later action.
export async function enrollmentStatus(owner: Scope, body: unknown, transaction: AuthorityTransaction) {
  const parsed = input.safeParse(body);
  if (!parsed.success) return { status: 400, body: { error: "invalid" } };
  if (currentTenantId() !== owner.tenantId) return denied;
  const { tenantId, userId, sessionId } = owner;
  const { intentId, challengeHash } = parsed.data;
  return transaction(async tx => {
    await requirePairingActor(tx, owner);
    const intent = await tx.pairingIntent.findFirst({
      where: { ...owner, id: intentId, challengeHash, decision: "APPROVE", claimedAt: { not: null } },
      select: { phoneSession: true, publicKey: true, deviceId: true, keyId: true },
    });
    if (!intent || sessionId === intent.phoneSession) return denied;
    const { phoneSession, publicKey, deviceId, keyId } = intent;
    const sessions = await tx.pairingSession.findMany({
      where: { tenantId, userId, revokedAt: null,
        OR: [{ id: sessionId, side: "owner" }, { id: phoneSession, side: "phone" }] },
      select: { authenticatedAt: true, expiresAt: true },
    });
    if (sessions.length !== 2) return denied;
    const key = await tx.deviceCredential.findFirst({
      where: { ...owner, phoneSession, publicKey, deviceId, keyId, delegationId: intentId,
        challengeHash, enrolledAt: { not: null }, revokedAt: null },
      select: { enrolledAt: true },
    });
    const enrolledAt = key?.enrolledAt;
    if (!enrolledAt) return denied;
    const now = await grantClockIn(tx);
    if (enrolledAt > now || sessions.some(s => s.authenticatedAt > enrolledAt || s.expiresAt <= now)) return denied;
    return { status: 200, body: { intentId, deviceId, keyId, fingerprint: fingerprint(publicKey),
      expiresAtMs: Math.min(...sessions.map(s => s.expiresAt.getTime())) } };
  });
}
