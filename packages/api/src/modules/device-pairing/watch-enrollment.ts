/**
 * MOB-12: how a Watch key becomes a key that may decide.
 *
 * Two signatures over the server's own facts, both made inside the last two minutes:
 *
 *   the phone's enrolled key (biometric prompt on the phone)
 *   ["braavo.watch-enrollment",1,"ES256",tenantId,userId,phoneDeviceId,phoneKeyId,
 *    watchDeviceId,watchKeyId,watchPublicKey,validForSec,expiresAtMs]
 *
 *   the new Watch key itself (proof that the Watch holds it)
 *   ["braavo.watch-possession",1,"ES256",tenantId,userId,phoneDeviceId,phoneKeyId,
 *    watchDeviceId,watchKeyId,watchPublicKey,expiresAtMs]
 *
 * So the phone's access token and pairing handle alone enrol nothing. The two names differ from
 * every other signed input (braavo.signed-approval, braavo.signed-stop, braavo.watch-decision),
 * and the phone's key signs the first in an operation of its own. No nonce: the public key is
 * the primary key of watch_credentials, so one statement can enrol one key once, also after
 * its revocation. Both strings are in mobile lib/watchEnrollment.ts, checked by test on each side.
 */
import { z } from "zod";

export const WATCH_ENROLLMENT_MS = 120_000;
/** Watch key validity: the table allows at most 30 days after enrolment. */
export const MAX_WATCH_VALID_SEC = 30 * 24 * 3600 - 300;

const x963 = z.string().regex(/^04[0-9a-f]{128}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);

export const enrollSchema = z.strictObject({
  publicKey: x963,
  phonePublicKey: x963,
  watchDeviceId: z.string().regex(/^watch:[a-f0-9]{32}$/),
  watchKeyId: z.string().regex(/^wkey:[a-f0-9]{32}$/),
  validForSec: z.number().int().min(3600).max(MAX_WATCH_VALID_SEC),
  expiresAtMs: z.number().int().positive().max(8_640_000_000_000_000),
  phoneSignature: signature,
  watchSignature: signature,
});

export type WatchEnrollment = Readonly<{
  tenantId: string; userId: string; phoneDeviceId: string; phoneKeyId: string;
  watchDeviceId: string; watchKeyId: string; publicKey: string; validForSec: number; expiresAtMs: number;
}>;

export const enrollmentInput = (e: WatchEnrollment) => JSON.stringify(["braavo.watch-enrollment", 1, "ES256",
  e.tenantId, e.userId, e.phoneDeviceId, e.phoneKeyId, e.watchDeviceId, e.watchKeyId, e.publicKey, e.validForSec, e.expiresAtMs]);

export const possessionInput = (e: WatchEnrollment) => JSON.stringify(["braavo.watch-possession", 1, "ES256",
  e.tenantId, e.userId, e.phoneDeviceId, e.phoneKeyId, e.watchDeviceId, e.watchKeyId, e.publicKey, e.expiresAtMs]);

async function importKey(hex: string) {
  try {
    return await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(hex, "hex")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    return null;
  }
}

/** ES256 raw r||s (64 bytes, base64url) over the UTF-8 input. */
export async function verifyEs256(publicKeyHex: string, input: string, sig64: string): Promise<boolean> {
  const key = await importKey(publicKeyHex);
  const sig = Buffer.from(sig64, "base64url");
  if (!key || sig.length !== 64 || sig.toString("base64url") !== sig64) return false;
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, new Uint8Array(sig),
    new TextEncoder().encode(input));
}

/** Both signatures, over fields the server put together, inside the window. */
export async function verifyEnrollment(e: WatchEnrollment, phonePublicKey: string,
  signatures: { phoneSignature: string; watchSignature: string }, nowMs: number): Promise<boolean> {
  if (!(e.expiresAtMs > nowMs && e.expiresAtMs <= nowMs + WATCH_ENROLLMENT_MS)) return false;
  return await verifyEs256(phonePublicKey, enrollmentInput(e), signatures.phoneSignature) &&
    await verifyEs256(e.publicKey, possessionInput(e), signatures.watchSignature);
}
