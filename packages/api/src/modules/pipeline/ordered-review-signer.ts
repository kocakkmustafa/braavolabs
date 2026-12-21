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

export type SignerKey = { publicKey: string; sessionId: string; deviceId: string; keyId: string };

/**
 * The account's one live enrolled signing key for (device, key), read through
 * the lock_ordered_review_signer definer: the restricted runtime role cannot
 * read pairing sessions or intents. The definer checks the live credential,
 * both live pairing sessions and the APPROVE-claimed intent on the database
 * clock and share-locks the credential and both sessions until commit, so a
 * concurrent revocation serializes with the caller's decision. The caller's
 * transaction must be bound to `account.tenantId` (app.tenant_id), or no row.
 */
export async function lockSignerKey(tx: Tx, account: { tenantId: string; userId: string },
  deviceId: string, keyId: string): Promise<SignerKey | null> {
  const rows = await tx.$queryRaw<Array<{ public_key: string; session_id: string; device_id: string; key_id: string }>>`
    SELECT public_key, session_id, device_id, key_id
    FROM public.lock_ordered_review_signer(${account.tenantId}, ${account.userId}, ${deviceId}, ${keyId})`;
  if (rows.length !== 1) return null;
  const [row] = rows;
  return { publicKey: row.public_key, sessionId: row.session_id, deviceId: row.device_id, keyId: row.key_id };
}

/** Returns the verified signer key or null. `now` must be database time. */
export async function verifyOrderedSigner(tx: Tx, s: OrderedSignatureScope, envelope: unknown, now: Date) {
  const hint = claimed.safeParse(envelope);
  if (!hint.success || !/^[0-9a-f-]{36}$/.test(s.challenge) || !/^[a-f0-9]{64}$/.test(s.actionHash)) return null;
  const key = await lockSignerKey(tx, { tenantId: s.tenantId, userId: s.userId },
    hint.data.payload.deviceId, hint.data.payload.keyId);
  if (!key) return null;
  try {
    const publicKey = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(key.publicKey, "hex")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const verified = await signedApproval.verifySignature(envelope, orderedSigningFields(s, key), publicKey, now.getTime());
    return verified ? { deviceId: verified.deviceId, keyId: verified.keyId } : null;
  } catch {
    return null;
  }
}
