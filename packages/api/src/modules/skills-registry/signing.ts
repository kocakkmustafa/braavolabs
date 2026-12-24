/**
 * Registry signatures (ed25519). The registry signs each approved version's manifest and the
 * revocation list; the CLI verifies both with the public key it ships with, so a skill can
 * only be installed — and only stays installed — on the registry's word.
 *
 * The private key lives only in the server environment (SKILL_REGISTRY_PRIVATE_KEY, PKCS8
 * PEM; literal "\n" accepted). It is created with `skill-registry:keygen`, never in the repo.
 *
 * Key change (EK3-01): when the server signs with the standby key, SKILL_REGISTRY_ROTATION
 * holds the public statement, signed by that key, that clients need to follow it
 * (docs/skill-registry-key-change.md). It is not a secret.
 */
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

/** JSON with object keys sorted at every level: the signed bytes do not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object).sort().map(k => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

let cached: KeyObject | null = null;
export function registryKey(env: NodeJS.ProcessEnv = process.env): KeyObject {
  if (cached && env === process.env) return cached;
  const pem = env.SKILL_REGISTRY_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!pem) throw new Error("SKILL_REGISTRY_PRIVATE_KEY is not set");
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("SKILL_REGISTRY_PRIVATE_KEY must be an ed25519 key");
  if (env === process.env) cached = key;
  return key;
}

/** True when a usable signing key is configured. Fail closed: callers must not sign, approve or publish a signed list without it. */
export function signingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try { registryKey(env); return true; } catch { return false; }
}

/** True when the server may sign now: it has a key, and a configured key change leads to that key. */
export function maySign(env: NodeJS.ProcessEnv = process.env): boolean {
  try { registryKey(env); activeRotation(env); return true; } catch { return false; }
}

/** Base64 SPKI DER — the form the CLI embeds. */
export const publicKeyB64 = (key: KeyObject) => createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");

export function signCanonical(value: unknown, key: KeyObject = registryKey()): { text: string; signature: string } {
  const text = canonicalJson(value);
  return { text, signature: sign(null, Buffer.from(text), key).toString("base64") };
}

export function verifyCanonical(text: string, signature: string, publicKeySpkiB64: string): boolean {
  try {
    const pub = createPublicKey({ key: Buffer.from(publicKeySpkiB64, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(text), pub, Buffer.from(signature, "base64"));
  } catch { return false; }
}

// ── key change ──────────────────────────────────────────────────────────────

/** What GET /skills/key-rotation publishes; the CLI's `KeyRotation`. */
export interface KeyRotation { signedRotation: string; signature: string }
export const ROTATION_KIND = "registry-key-rotation";

/** A public registry key in its one accepted spelling: canonical base64 SPKI, ed25519. */
export function isRegistryPublicKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length !== 60) return false;
  try {
    const parsed = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    return parsed.asymmetricKeyType === "ed25519" && parsed.export({ type: "spki", format: "der" }).toString("base64") === key;
  } catch { return false; }
}

/** The statement that retires `from`, signed by the key that replaces it. */
export function signRotation(from: string, next: KeyObject, issuedAt = new Date()): KeyRotation {
  if (next.type !== "private" || next.asymmetricKeyType !== "ed25519") throw new Error("the new key must be a private ed25519 key");
  const to = publicKeyB64(next);
  if (!isRegistryPublicKey(from) || from === to) throw new Error("the old public key is not a registry key, or it is the new key itself");
  const { text, signature } = signCanonical({ version: 1, kind: ROTATION_KIND, from, to, issuedAt: issuedAt.toISOString() }, next);
  return { signedRotation: text, signature };
}

/** The statement's two keys when it is well formed and signed by the key it moves to; else null. */
export function readRotation(rotation: unknown): { from: string; to: string } | null {
  try {
    const { signedRotation, signature } = rotation as KeyRotation;
    if (typeof signedRotation !== "string" || typeof signature !== "string") return null;
    const d = JSON.parse(signedRotation);
    return d?.version === 1 && d.kind === ROTATION_KIND && isRegistryPublicKey(d.from) && isRegistryPublicKey(d.to) && d.from !== d.to &&
      typeof d.issuedAt === "string" && Number.isFinite(Date.parse(d.issuedAt)) && verifyCanonical(signedRotation, signature, d.to)
      ? { from: d.from, to: d.to } : null;
  } catch { return null; }
}

/**
 * The key change this server follows: null when none is configured. Throws when one is configured
 * that is damaged or does not lead to the key the server signs with, so a half-done change is
 * noticed instead of being published.
 */
export function activeRotation(env: NodeJS.ProcessEnv = process.env): { statement: KeyRotation; from: string; to: string } | null {
  const raw = env.SKILL_REGISTRY_ROTATION?.trim();
  if (!raw) return null;
  let statement: KeyRotation | null = null;
  try { statement = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as KeyRotation; } catch { /* refused below */ }
  const keys = readRotation(statement);
  if (!statement || !keys || !signingConfigured(env) || publicKeyB64(registryKey(env)) !== keys.to) {
    throw new Error("SKILL_REGISTRY_ROTATION does not lead to the key this server signs with");
  }
  return { statement: { signedRotation: statement.signedRotation, signature: statement.signature }, ...keys };
}

/**
 * The signature to give out for a stored manifest. A manifest approved before the key change
 * carries the retired key's signature, which clients no longer accept: the same bytes are signed
 * with the current key, only when the retired key had signed exactly them and they name exactly
 * this row. Everything else is returned as it is stored; the client judges it.
 */
export function servedSignature(row: { name: string; version: string; sha256: string; signedManifest: string | null; signature: string | null }, env: NodeJS.ProcessEnv = process.env): string | null {
  const { signedManifest, signature } = row;
  if (!signedManifest || !signature) return signature;
  const rotation = activeRotation(env);
  if (!rotation || !verifyCanonical(signedManifest, signature, rotation.from)) return signature;
  try {
    const m = JSON.parse(signedManifest);
    if (m.name !== row.name || m.version !== row.version || m.sha256 !== row.sha256) return signature;
  } catch { return signature; }
  return sign(null, Buffer.from(signedManifest), registryKey(env)).toString("base64");
}
