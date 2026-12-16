/**
 * YENI-33 standalone QR contract. A scan only identifies a pending challenge.
 * It cannot authenticate a user, prove device possession or authorize pairing.
 * Nothing here registers a device, persists data, consumes a challenge or calls a service.
 */
import { z } from "zod";

export const PAIRING_VERSION = 1;
/** Upper bound for this isolated v1 draft only. */
export const MAX_PAIRING_LIFETIME_MS = 120_000;
const prefix = `BRAAVO-PAIR|${PAIRING_VERSION}|`;
const hex256 = /^[0-9a-f]{64}$/;
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const scopeSchema = z.strictObject({ tenantId: id, userId: id, sessionId: id });
const recordSchema = z.strictObject({
  version: z.literal(PAIRING_VERSION),
  ...scopeSchema.shape,
  challengeHash: z.string().length(64).regex(hex256),
  issuedAtMs: timestamp,
  expiresAtMs: timestamp,
  consumedAtMs: timestamp.nullable(),
});

export type PairingScope = z.infer<typeof scopeSchema>;
export type PairingRecord = z.infer<typeof recordSchema>;
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

function webCrypto() {
  // Node exposes Web Crypto without the browser's secure-context flag.
  if ("isSecureContext" in globalThis && Reflect.get(globalThis, "isSecureContext") !== true) return null;
  return globalThis.crypto?.subtle ? globalThis.crypto : null;
}

/** The entire canonical ASCII text, including the protocol and version, is hashed.
 * Forward only the digest for lookup. Never log the scanned text. */
export async function parsePairingQr(text: unknown): Promise<Pick<PairingRecord, "version" | "challengeHash"> | null> {
  if (typeof text !== "string" || text.length !== prefix.length + 64 ||
      !text.startsWith(prefix) || !hex256.test(text.slice(prefix.length))) return null;
  try {
    const crypto = webCrypto();
    if (!crypto) return null;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return { version: PAIRING_VERSION, challengeHash: hex(new Uint8Array(digest)) };
  } catch { return null; }
}

/** Supply the authenticated account, tenant, originating session and trusted
 * server time. Display only qrText. Persist only record, with a unique digest. */
export async function issuePairingChallenge(
  scope: PairingScope, nowMs: number,
): Promise<{ qrText: string; record: PairingRecord } | null> {
  try {
    const binding = scopeSchema.safeParse(scope);
    if (!binding.success || !timestamp.safeParse(nowMs).success) return null;
    const expiresAtMs = nowMs + MAX_PAIRING_LIFETIME_MS;
    if (!timestamp.safeParse(expiresAtMs).success) return null;
    const crypto = webCrypto();
    if (!crypto) return null;
    const qrText = prefix + hex(crypto.getRandomValues(new Uint8Array(32)));
    const parsed = await parsePairingQr(qrText);
    if (!parsed) return null;
    return { qrText, record: { ...binding.data, ...parsed, issuedAtMs: nowMs, expiresAtMs, consumedAtMs: null } };
  } catch { return null; }
}

/**
 * Read-only preflight using a trusted stored record and independently authenticated
 * scope. Do not accept either from the scan. Concurrent callers can both pass.
 * Before binding a device, verify the device and atomically consume exactly one
 * matching unused record in the same transaction as the binding. Recheck digest,
 * version, scope and lifetime against the database clock in the conditional write.
 */
export async function isPairingEligible(
  qrText: unknown, stored: unknown, scope: unknown, nowMs: number,
): Promise<boolean> {
  try {
    if (!stored || typeof stored !== "object" || !Object.hasOwn(stored, "consumedAtMs")) return false;
    const record = recordSchema.safeParse(stored);
    const binding = scopeSchema.safeParse(scope);
    if (!record.success || !binding.success || !timestamp.safeParse(nowMs).success) return false;
    const row = record.data;
    if (row.consumedAtMs !== null || row.tenantId !== binding.data.tenantId ||
        row.userId !== binding.data.userId || row.sessionId !== binding.data.sessionId ||
        nowMs < row.issuedAtMs || nowMs >= row.expiresAtMs ||
        row.expiresAtMs - row.issuedAtMs > MAX_PAIRING_LIFETIME_MS) return false;
    const parsed = await parsePairingQr(qrText);
    return parsed !== null && parsed.challengeHash === row.challengeHash;
  } catch { return false; }
}
