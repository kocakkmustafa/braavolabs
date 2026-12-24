import { createCipheriv, createDecipheriv, createHash, createPrivateKey, randomBytes, scryptSync, sign, verify, createPublicKey, type KeyObject } from "node:crypto";
import { canonicalJson, isRegistryPublicKey, publicKeyB64 } from "./signing";

/**
 * A recovery copy of a registry key (EK3-01, docs/skill-registry-key-change.md): an encrypted file
 * and a recovery code. Either one alone is useless, so they are kept in different places. The code
 * is made here (136 random bits), never chosen by a person. Only Node's own functions are used:
 * scrypt, AES-256-GCM and ed25519.
 *
 * No message of this file holds a key, a code or the text of an inner error.
 */
export class RecoveryError extends Error {}

const FORMAT = "braavolabs-registry-recovery.v1";
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford: no I, L, O, U
const SECRET_BYTES = 17;
const CHECK_BYTES = 3;
const SCRYPT = { N: 2 ** 13, r: 8, p: 1 };

const checkOf = (secret: Buffer) => createHash("sha256").update(secret).digest().subarray(0, CHECK_BYTES);

/** 32 characters in groups of four; the last ones notice a typing mistake. */
export function newRecoveryCode(): string {
  const secret = randomBytes(SECRET_BYTES);
  let bits = 0, held = 0, out = "";
  for (const byte of Buffer.concat([secret, checkOf(secret)])) {
    held = (held << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(held >> bits) & 31]; }
    held &= (1 << bits) - 1;
  }
  return out.match(/.{4}/g)!.join("-");
}

/** The secret behind a typed code. Case, spaces, dashes and the usual look-alikes do not matter. */
function readCode(typed: string): Buffer {
  const text = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const bytes: number[] = [];
  let bits = 0, held = 0;
  for (const c of text) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new RecoveryError("The recovery code has a character that cannot be in it.");
    held = (held << 5) | v;
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((held >> bits) & 255); held &= (1 << bits) - 1; }
  }
  const all = Buffer.from(bytes);
  if (text.length !== 32 || !checkOf(all.subarray(0, SECRET_BYTES)).equals(all.subarray(SECRET_BYTES))) {
    throw new RecoveryError("The recovery code has a typing mistake. Check it group by group.");
  }
  return all.subarray(0, SECRET_BYTES);
}

interface CopyFile { format: string; publicKey: string; createdAt: string; salt: string; iv: string; tag: string; data: string }
const bound = (f: Pick<CopyFile, "createdAt" | "format" | "publicKey">) =>
  Buffer.from(canonicalJson({ format: f.format, publicKey: f.publicKey, createdAt: f.createdAt }));

/** The registry's private key from a PEM text, or a plain refusal. */
export function readPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try { key = createPrivateKey(pem); } catch { throw new RecoveryError("This is not a private key file."); }
  if (key.asymmetricKeyType !== "ed25519") throw new RecoveryError("This key is not an ed25519 key, so it is not a registry key.");
  return key;
}

export function makeRecoveryCopy(key: KeyObject, code: string, now = new Date()): string {
  const secret = readCode(code);
  const salt = randomBytes(16), iv = randomBytes(12);
  const head = { format: FORMAT, publicKey: publicKeyB64(key), createdAt: now.toISOString() };
  const wrap = scryptSync(secret, salt, 32, SCRYPT);
  const plain = key.export({ type: "pkcs8", format: "der" });
  try {
    const cipher = createCipheriv("aes-256-gcm", wrap, iv);
    cipher.setAAD(bound(head));
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    const b64 = (b: Buffer) => b.toString("base64");
    return `${JSON.stringify({ ...head, salt: b64(salt), iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) }, null, 2)}\n`;
  } finally { plain.fill(0); wrap.fill(0); secret.fill(0); }
}

const damaged = () => new RecoveryError("This file is not a recovery copy, or it is damaged.");

/**
 * Opens a copy and proves it: the restored key must be the one the file names (and the one asked
 * for), and must sign a fresh challenge that this public key verifies.
 */
export function openRecoveryCopy(text: string, code: string, expectedPublicKey?: string): KeyObject {
  let file: CopyFile;
  try { file = JSON.parse(text) as CopyFile; } catch { throw damaged(); }
  const fields = ["createdAt", "salt", "iv", "tag", "data"] as const;
  if (!file || file.format !== FORMAT || !isRegistryPublicKey(file.publicKey) || fields.some(f => typeof file[f] !== "string")) throw damaged();
  const [salt, iv, tag, data] = [file.salt, file.iv, file.tag, file.data].map(v => Buffer.from(v, "base64"));
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw damaged();
  if (expectedPublicKey && expectedPublicKey !== file.publicKey) throw new RecoveryError("This is a copy of another key.");
  const secret = readCode(code);
  const wrap = scryptSync(secret, salt, 32, SCRYPT);
  let plain: Buffer | undefined;
  try {
    const open = createDecipheriv("aes-256-gcm", wrap, iv, { authTagLength: 16 });
    open.setAAD(bound(file));
    open.setAuthTag(tag);
    plain = Buffer.concat([open.update(data), open.final()]);
    const key = createPrivateKey({ key: plain, format: "der", type: "pkcs8" });
    const challenge = randomBytes(32);
    const known = createPublicKey({ key: Buffer.from(file.publicKey, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519" || publicKeyB64(key) !== file.publicKey || !verify(null, challenge, known, sign(null, challenge, key))) throw damaged();
    return key;
  } catch {
    throw new RecoveryError("The code does not open this file: it belongs to another copy, or the file was changed.");
  } finally { plain?.fill(0); wrap.fill(0); secret.fill(0); }
}
