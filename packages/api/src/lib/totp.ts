/**
 * BRA-118 (M-22): RFC 6238 TOTP and one-time recovery codes, dependency-free
 * (node:crypto only — no new package, no lockfile change).
 *
 * Parameters are the interoperable authenticator-app defaults and are fixed on
 * purpose: HMAC-SHA1, 6 digits, 30 s step. (RFC 4226/6238 SHA-1 is safe here:
 * HMAC does not depend on collision resistance, and Google Authenticator /
 * Authy / 1Password / Microsoft Authenticator only reliably support SHA-1.)
 */
import crypto from "node:crypto";

export const TOTP_DIGITS = 6;
export const TOTP_STEP_SECONDS = 30;
/** Accepted clock skew in steps on each side of "now" (±30 s). */
export const TOTP_WINDOW = 1;
const SECRET_BYTES = 20; // 160 bits, the RFC 4226 recommended length

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Strict decoder: upper/lower case, optional spaces/dashes/padding; anything else throws. */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error("Invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random shared secret, base32 (what the user's authenticator app stores). */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(SECRET_BYTES));
}

/** RFC 4226 HOTP value for one counter (exported for the RFC test vectors). */
export function hotp(secretBase32: string, counter: number, digits = TOTP_DIGITS): string {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    (hmac[offset + 1]! << 16) |
    (hmac[offset + 2]! << 8) |
    hmac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

export function totpAt(secretBase32: string, nowMs: number): string {
  return hotp(secretBase32, totpStep(nowMs));
}

function safeEqualDigits(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Verify a user-entered code. Returns the matched time step, or null.
 *
 * `lastUsedStep` gives replay protection (RFC 6238 §5.2): a step at or below
 * the last accepted one is refused, so a code observed over a shoulder or in a
 * log cannot be used twice, nor can an older in-window code after a newer one.
 * All candidate steps are compared (no early exit) in constant time.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  nowMs: number = Date.now(),
  lastUsedStep: number | null = null,
): number | null {
  const normalized = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(normalized)) return null;
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta++) {
    const step = current + delta;
    if (step < 0) continue;
    const ok = safeEqualDigits(hotp(secretBase32, step), normalized);
    if (ok && matched === null && (lastUsedStep === null || step > lastUsedStep)) matched = step;
  }
  return matched;
}

/** otpauth:// URI the client renders as a QR code (label and issuer are URL-encoded). */
export function otpauthUri(secretBase32: string, accountEmail: string, issuer = "Braavolabs"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountEmail)}`;
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ─── Recovery codes ─────────────────────────────────────────────────────────

export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I: read aloud / typed from paper
const RECOVERY_GROUP = 5;

/** `XXXXX-XXXXX` (10 chars of a 32-symbol alphabet = 50 bits), uniform via rejection-free masking (32 = 2^5). */
export function generateRecoveryCode(): string {
  const bytes = crypto.randomBytes(RECOVERY_GROUP * 2);
  let chars = "";
  for (const b of bytes) chars += RECOVERY_ALPHABET[b & 31];
  return `${chars.slice(0, RECOVERY_GROUP)}-${chars.slice(RECOVERY_GROUP)}`;
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const set = new Set<string>();
  while (set.size < count) set.add(generateRecoveryCode());
  return [...set];
}

/** Canonical form for hashing: case-insensitive, dash/space-insensitive; null when the shape is wrong. */
export function normalizeRecoveryCode(input: string): string | null {
  const clean = input.replace(/[\s-]/g, "").toUpperCase();
  if (clean.length !== RECOVERY_GROUP * 2) return null;
  for (const ch of clean) if (!RECOVERY_ALPHABET.includes(ch)) return null;
  return clean;
}

/**
 * Keyed hash for storage. Recovery codes carry 50 bits of CSPRNG entropy and
 * are single-use + rate-limited, so a keyed fast hash (HMAC-SHA256) is the
 * right tool (a slow password hash adds no safety here and would make
 * verification a CPU-DoS lever). `key` is a server secret; a database dump
 * alone cannot be used to confirm a guessed code.
 */
export function hashRecoveryCode(normalized: string, key: Buffer | string): string {
  return crypto.createHmac("sha256", key).update(`mfa-recovery:${normalized}`).digest("hex");
}
