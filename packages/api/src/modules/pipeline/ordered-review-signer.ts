import { signedApproval } from "@braavo/core";
import type { Prisma } from "@prisma/client";
import { z } from "zod";

// EKP-08: an ordered-review decision counts only when the named reviewer signs
// it with their own enrolled phone key (AJS-08 ES256 contract). The owner's
// session or key can never stand in for a reviewer: credentials are bound to
// one user and the public key is globally unique. Private helper, no route.
type Tx = Prisma.TransactionClient;
export type OrderedSignatureScope = {
  tenantId: string; userId: string; runId: string; stepIndex: number; position: number;
  challenge: string; actionHash: string; expiresAt: Date; decision: "APPROVED" | "REJECTED";
};
type Key = { deviceId: string; keyId: string; sessionId: string };

// Domain-separated from paired spend approvals (p16_ ids, exact-action hash).
export function orderedSigningFields(s: OrderedSignatureScope, key: Key): signedApproval.Decision {
  return {
    tenantId: s.tenantId, userId: s.userId, deviceId: key.deviceId, keyId: key.keyId, sessionId: key.sessionId,
    runId: s.runId, approvalId: "ordered-review:" + s.challenge, actionId: `step:${s.stepIndex}:${s.position}`,
    actionHash: "v1:" + s.actionHash, nonce: s.challenge.replace(/-/g, ""),
    expiresAtMs: s.expiresAt.getTime(), decision: s.decision,
  };
}

/** True when a pipeline step names ordered reviewers, whatever their shape (fail closed). */
export function hasOrderedReview(step: unknown): boolean {
  if (!step || typeof step !== "object") return false;
  const config = (step as { config?: unknown }).config;
  return !!config && typeof config === "object" && "orderedApprovers" in config;
}

const claimed = z.object({ payload: z.object({ deviceId: z.string().min(1).max(200), keyId: z.string().min(1).max(200) }) });

/** Returns the verified signer key or null. `now` must be database time. */
export async function verifyOrderedSigner(tx: Tx, s: OrderedSignatureScope, envelope: unknown, now: Date) {
  const hint = claimed.safeParse(envelope);
  if (!hint.success || !/^[0-9a-f-]{36}$/.test(s.challenge) || !/^[a-f0-9]{64}$/.test(s.actionHash)) return null;
  const account = { tenantId: s.tenantId, userId: s.userId };
  const keys = await tx.deviceCredential.findMany({
    where: { ...account, deviceId: hint.data.payload.deviceId, keyId: hint.data.payload.keyId,
      revokedAt: null, enrolledAt: { lte: now } },
    select: { publicKey: true, sessionId: true, phoneSession: true, delegationId: true, challengeHash: true,
      deviceId: true, keyId: true },
    take: 2,
  });
  if (keys.length !== 1) return null;
  const key = keys[0];
  if (!key.delegationId || key.sessionId === key.phoneSession) return null;
  // Both of the reviewer's own pairing sessions must still be live.
  const sessions = await tx.pairingSession.count({ where: {
    ...account, revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now },
    OR: [{ id: key.sessionId, side: "owner" }, { id: key.phoneSession, side: "phone" }],
  } });
  if (sessions !== 2) return null;
  const intent = await tx.pairingIntent.findFirst({
    where: { ...account, id: key.delegationId, sessionId: key.sessionId, phoneSession: key.phoneSession,
      publicKey: key.publicKey, deviceId: key.deviceId, keyId: key.keyId, challengeHash: key.challengeHash,
      decision: "APPROVE", claimedAt: { lte: now } },
    select: { id: true },
  });
  if (!intent) return null;
  try {
    const publicKey = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(key.publicKey, "hex")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const verified = await signedApproval.verifySignature(envelope, orderedSigningFields(s, key), publicKey, now.getTime());
    return verified ? { deviceId: verified.deviceId, keyId: verified.keyId } : null;
  } catch {
    return null;
  }
}
