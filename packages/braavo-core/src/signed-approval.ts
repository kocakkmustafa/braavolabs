/**
 * YENI-35: isolated ES256 contract for an exact-action decision. No route
 * accepts this yet. Do not send it through the legacy relay or /decide
 * parsers: they can strip fields. A failure must never fall back to unsigned.
 *
 * This binds the API approval and the local action separately. The verifier
 * needs their trusted mapping, the authenticated user and the enrolled key.
 * It cannot authorize a caller, validate a note or INPUT answer, consume a
 * nonce, or replace a pending-row check inside the decision transaction.
 */
import { z } from "zod";

const protocol = "braavo.signed-approval";
const version = 1;
const algorithm = "ES256";
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const payload = z.strictObject({
  tenantId: id,
  userId: id,
  deviceId: id,
  keyId: id,
  sessionId: id,
  runId: id,
  approvalId: id,
  actionId: id,
  // Match the API's exact-action stamp without reimplementing its hash.
  actionHash: z.string().regex(/^v1:[0-9a-f]{64}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  expiresAtMs: timestamp,
  decision: z.enum(["APPROVED", "REJECTED"]),
});

const envelope = z.strictObject({
  protocol: z.literal(protocol),
  version: z.literal(version),
  algorithm: z.literal(algorithm),
  payload,
  // 64 raw P1363 bytes, base64url without padding. Final four bits must be zero.
  signature: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/),
});

export type Decision = Readonly<z.infer<typeof payload>>;
export type Envelope = z.infer<typeof envelope>;

function encode(d: Decision): string {
  return JSON.stringify([
    protocol, version, algorithm, d.tenantId, d.userId, d.deviceId, d.keyId, d.sessionId,
    d.runId, d.approvalId, d.actionId, d.actionHash, d.nonce, d.expiresAtMs, d.decision,
  ]);
}

/** Sign the UTF-8 bytes of this exact array. No object ordering or locale rules. */
export function signingInput(value: unknown): string | null {
  const parsed = payload.safeParse(value);
  return parsed.success ? encode(parsed.data) : null;
}

/**
 * Verify only the signed fields against independently supplied expectations.
 * The public key must come from a trusted, active tenant/user/device/key
 * binding. Use authoritative time. Return a snapshot, never the raw object.
 * Recheck expiry and atomically claim the pending decision in storage before
 * any effect. Replay protection must use the grant identity, not the signature.
 */
export async function verifySignature(
  value: unknown,
  expected: Decision,
  publicKey: Parameters<typeof globalThis.crypto.subtle.verify>[1],
  nowMs: number,
): Promise<Decision | null> {
  try {
    const parsed = envelope.safeParse(value);
    if (!parsed.success || !timestamp.safeParse(nowMs).success) return null;
    const { payload: decision, signature } = parsed.data;
    if (decision.expiresAtMs <= nowMs) return null;
    const text = encode(decision);
    if (signingInput(expected) !== text) return null;
    const alg = publicKey.algorithm;
    if (publicKey.type !== "public" || alg.name !== "ECDSA" || !("namedCurve" in alg) || alg.namedCurve !== "P-256") return null;
    const raw = atob(signature.replace(/-/g, "+").replace(/_/g, "/") + "==");
    const valid = await globalThis.crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, publicKey,
      Uint8Array.from(raw, c => c.charCodeAt(0)), new TextEncoder().encode(text),
    );
    return valid ? Object.freeze(decision) : null;
  } catch {
    return null;
  }
}
