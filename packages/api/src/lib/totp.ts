/**
 * Codes of the second step (docs/sign-in-security.md): RFC 6238 and one-time recovery codes, node:crypto only.
 * SHA-1, six digits and 30 seconds are what every authenticator app understands; HMAC does not need a
 * collision-resistant hash.
 */
import crypto from "node:crypto";

const STEP_SECONDS = 30;
/** Accepted clock drift in steps on each side. */
const DRIFT = 1;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** 160 random bits in base32, as an authenticator app stores them. */
export function newTotpKey(): string {
  let bits = "";
  for (const byte of crypto.randomBytes(20)) bits += byte.toString(2).padStart(8, "0");
  return bits.match(/.{5}/g)!.map((five) => BASE32[parseInt(five, 2)]).join("");
}

function fromBase32(text: string): Buffer {
  let bits = "";
  for (const char of text) {
    const value = BASE32.indexOf(char);
    if (value < 0) throw new Error("Invalid base32 character");
    bits += value.toString(2).padStart(5, "0");
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((eight) => parseInt(eight, 2)));
}

export const totpStep = (now = Date.now()): number => Math.floor(now / 1000 / STEP_SECONDS);

/** The code of one time step (RFC 4226). */
export function totpCode(base32: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac("sha1", fromBase32(base32)).update(counter).digest();
  const binary = mac.readUInt32BE(mac[mac.length - 1]! & 0x0f) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, "0");
}

/** The time step the code belongs to, or null. A step at or before the last accepted one is refused. */
export function matchTotp(base32: string, code: string, lastStep: number | null, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const given = Buffer.from(code);
  let matched: number | null = null;
  for (let step = totpStep(now) - DRIFT; step <= totpStep(now) + DRIFT; step++) {
    const same = crypto.timingSafeEqual(Buffer.from(totpCode(base32, step)), given);
    if (same && matched === null && step > (lastStep ?? -1)) matched = step;
  }
  return matched;
}

/** What an authenticator app reads from a QR code or a link. */
export function otpauthLink(base32: string, account: string): string {
  const query = new URLSearchParams({ secret: base32, issuer: "Braavolabs", algorithm: "SHA1", digits: "6", period: String(STEP_SECONDS) });
  return `otpauth://totp/Braavolabs:${encodeURIComponent(account)}?${query}`;
}

const RECOVERY_CODES = 10;
/** No 0, O, 1 and I: these codes are read from paper. */
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Ten codes of 80 random bits, written as four groups of four. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () =>
    [...crypto.randomBytes(16)].map((b) => RECOVERY_ALPHABET[b & 31]).join("").replace(/(.{4})(?=.)/g, "$1-"));
}

/**
 * What is stored of a recovery code, bound to the account. Null: it does not look like one. A plain digest is
 * enough for 80 random bits.
 */
export function recoveryDigest(userId: string, code: string): string | null {
  const plain = code.replace(/[\s-]/g, "").toUpperCase();
  if (plain.length !== 16 || [...plain].some((c) => !RECOVERY_ALPHABET.includes(c))) return null;
  return crypto.createHash("sha256").update(JSON.stringify(["second-step-recovery", userId, plain])).digest("hex");
}
