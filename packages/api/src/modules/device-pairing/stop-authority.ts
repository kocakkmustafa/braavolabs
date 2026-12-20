import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { scopeSchema, type Binding, type Scope } from "./contract";
import { deviceProof } from "./proof";
import type { PublicKey } from "./service";

// BRA-408 trusted Stop authority. A signed approval or rejection never
// authorizes Stop: the protocol name and field set below are distinct, so no
// decision envelope verifies here and no stop envelope verifies as a decision.
// Nothing calls this yet and the relay kill path is unchanged (OFF). Never block
// an emergency Stop on this reader, never use it to retire a run or relay.
export const stopProtocol = "braavo.signed-stop";
const version = 1;
const algorithm = "ES256";
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const payload = z.strictObject({
  tenantId: id, userId: id, deviceId: id, keyId: id,
  sessionId: id, // authenticated origin session that owns the relay session
  runId: id, relaySessionId: id,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  expiresAtMs: timestamp,
});
const envelope = z.strictObject({
  protocol: z.literal(stopProtocol), version: z.literal(version), algorithm: z.literal(algorithm),
  payload,
  signature: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/),
});
export type Stop = Readonly<z.infer<typeof payload>>;

function encode(s: Stop): string {
  return JSON.stringify([stopProtocol, version, algorithm, s.tenantId, s.userId, s.deviceId, s.keyId,
    s.sessionId, s.runId, s.relaySessionId, s.nonce, s.expiresAtMs]);
}

/** Sign the UTF-8 bytes of this exact array. */
export function stopSigningInput(value: unknown): string | null {
  const parsed = payload.safeParse(value);
  return parsed.success ? encode(parsed.data) : null;
}

export async function verifyStopSignature(
  value: unknown, expected: Stop, key: PublicKey, nowMs: number,
): Promise<Stop | null> {
  try {
    const parsed = envelope.safeParse(value);
    if (!parsed.success || !timestamp.safeParse(nowMs).success) return null;
    const { payload: stop, signature } = parsed.data;
    if (stop.expiresAtMs <= nowMs) return null;
    const text = encode(stop);
    if (stopSigningInput(expected) !== text) return null;
    const alg = key.algorithm;
    if (key.type !== "public" || alg.name !== "ECDSA" || !("namedCurve" in alg) || alg.namedCurve !== "P-256") return null;
    const raw = atob(signature.replace(/-/g, "+").replace(/_/g, "/") + "==");
    const valid = await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
      Uint8Array.from(raw, c => c.charCodeAt(0)), new TextEncoder().encode(text));
    return valid ? Object.freeze(stop) : null;
  } catch {
    return null;
  }
}

const ref = z.string().regex(/^[0-9a-f]{32}$/);
const subjects = z.strictObject({
  actorRef: ref, deviceRef: ref, sessionRef: ref, phoneSessionRef: ref,
  // Same field set as the decision receipt so braavo.daily.v1 hashes it
  // unchanged: approvalRef names this Stop event, actionRef the relay session.
  scope: z.strictObject({ tenantRef: ref, runRef: ref, approvalRef: ref, actionRef: ref }),
});
export const stopReceiptV1 = subjects.extend({
  receiptRef: ref,
  decidedAtMs: timestamp,
  protocol: z.literal("braavo.stop-audit"),
  version: z.literal(1),
  decision: z.literal("STOPPED"),
}).refine(r => r.sessionRef !== r.phoneSessionRef);

// Backend-owned, authorized server context only. Never from the envelope.
export interface StopAuthority {
  origin: Scope;
  phone: Scope;
  expected: Stop;
  references: z.infer<typeof subjects>;
  activeKey(origin: Scope, binding: Binding, phone: Scope): Promise<PublicKey | null>;
  // Recheck both live sessions, membership, that the run owns this relay
  // session and has not ended, active key and nonce under lock. Claim once and
  // append the immutable chain event in the same transaction. Return only the
  // newly committed row, never a replay or preflight.
  claimOnce(verified: Stop, phone: Scope, key: PublicKey): Promise<{
    status: "committed";
    stop: Stop;
    phoneSessionId: string;
    references: z.infer<typeof subjects>;
    receiptRef: string;
    decidedAtMs: number;
  } | null>;
}

// A missing receipt is not permission to retry, publish a kill or skip the
// chain. The caller publishes the relay Stop only after this returns a receipt.
export async function stopReceipt(authority: StopAuthority, input: unknown, now = Date.now) {
  try {
    const origin = Object.freeze(scopeSchema.parse(authority.origin));
    const phone = Object.freeze(scopeSchema.parse(authority.phone));
    if (origin.tenantId !== phone.tenantId || origin.userId !== phone.userId ||
        origin.sessionId === phone.sessionId) return null;
    const refs = subjects.parse(authority.references);
    if (refs.sessionRef === refs.phoneSessionRef) return null;
    const expected = Object.freeze({ ...authority.expected });
    const text = stopSigningInput(expected);
    if (!text) return null;
    let key: PublicKey | null = null;
    const verify = deviceProof<Stop & Scope & Binding>(verifyStopSignature, async (scope, binding) => {
      key = await authority.activeKey(scope, binding, phone);
      return key;
    }, now);
    const verified = await verify(origin, expected as Stop & Scope & Binding, input);
    if (!key || !verified || stopSigningInput(verified) !== text) return null;
    const row = await authority.claimOnce(verified, phone, key);
    if (row?.status !== "committed" || row.phoneSessionId !== phone.sessionId ||
        stopSigningInput(row.stop) !== text || row.decidedAtMs >= verified.expiresAtMs) return null;
    const stored = subjects.parse(row.references);
    if (!isDeepStrictEqual(stored, refs)) return null;
    return stopReceiptV1.parse({
      protocol: "braavo.stop-audit", version: 1, decision: "STOPPED",
      receiptRef: row.receiptRef, decidedAtMs: row.decidedAtMs, ...stored,
    });
  } catch {
    return null;
  }
}
