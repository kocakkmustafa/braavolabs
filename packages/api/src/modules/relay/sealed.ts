/**
 * Sealed relay frames (ONY-15, BRA-506) — end-to-end encrypted content the
 * relay forwards but cannot read. Behind RELAY_SEALED_ENVELOPE (default OFF).
 *
 * The relay only ever sees routing metadata (frame type, epoch, sender
 * counter, nonce, key ids, public agreement keys and their device-key
 * bindings) and an opaque ciphertext. It never holds a private key, never
 * decodes `ct`, and never redacts it: redaction would need the plaintext.
 * Schemas are `.strict()`, so a client cannot leak readable content next
 * to the ciphertext in an extra field.
 *
 * Suite X25519-HKDF-SHA256-A256GCM. The canonical strings below are the
 * contract shared with the CLI, desktop and mobile clients; the reference
 * client implementation and fixed vectors live in __tests__/sealed-reference.ts
 * and __tests__/sealed-v1.json. Design: docs/relay-sealed-envelope.md.
 */
import { z } from "zod";

export const relaySealedEnvelopeEnabled = (): boolean => process.env.RELAY_SEALED_ENVELOPE === "true";

export const SEALED = "sealed";
export const SEALED_KEY = "sealed-key";
export const SEALED_TYPES: readonly string[] = [SEALED, SEALED_KEY];
export const SEALED_SUITE = "X25519-HKDF-SHA256-A256GCM";

/** Ciphertext bound: the largest plaintext frame (output, ~200KB base64) plus the GCM tag, base64url. */
export const MAX_SEALED_CT_LEN = 270_000;
/**
 * Commands carry one steer of at most 4000 characters: up to 3 UTF-8 bytes per
 * UTF-16 unit plus JSON and tag fits; a steer full of JSON-escaped control
 * characters (6 bytes each) may not, and is refused (400) rather than buffered.
 */
export const MAX_SEALED_COMMAND_CT_LEN = 22_000;
export const MAX_KEY_ID_LEN = 200;
export const MAX_WRAPS = 8;

const b64url = (exact?: number, min = 1, max = MAX_SEALED_CT_LEN) => {
  const base = z.string().regex(/^[A-Za-z0-9_-]+$/, "base64url");
  return exact === undefined ? base.min(min).max(max) : base.length(exact);
};
// Encoded lengths of fixed-size binary fields (unpadded base64url).
const NONCE_B64 = 16; // 12 bytes
const X25519_PUB_B64 = 43; // 32 bytes
const ES256_SIG_B64 = 86; // 64 bytes, IEEE P1363 r||s
const WRAPPED_KEY_B64 = 64; // 32-byte key + 16-byte tag
const MIN_CT_B64 = 23; // at least 1 plaintext byte + 16-byte tag

const epoch = z.number().int().min(1).max(2_147_483_647);
const keyId = z.string().min(1).max(MAX_KEY_ID_LEN).regex(/^[\x21-\x7e]+$/, "printable ASCII, no spaces");

export const SealedFrameSchema = z.object({
  type: z.literal(SEALED),
  v: z.literal(1),
  suite: z.literal(SEALED_SUITE),
  epoch,
  kid: keyId,
  ctr: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  nonce: b64url(NONCE_B64),
  ct: b64url(undefined, MIN_CT_B64),
}).strict();
export type SealedFrame = z.infer<typeof SealedFrameSchema>;

export const SealedKeyFrameSchema = z.object({
  type: z.literal(SEALED_KEY),
  v: z.literal(1),
  suite: z.literal(SEALED_SUITE),
  epoch,
  sender: z.object({
    keyId,
    agreementPub: b64url(X25519_PUB_B64),
    binding: b64url(ES256_SIG_B64),
  }).strict(),
  wraps: z.array(z.object({
    keyId,
    nonce: b64url(NONCE_B64),
    ct: b64url(WRAPPED_KEY_B64),
  }).strict()).max(MAX_WRAPS)
    .refine(ws => new Set(ws.map(w => w.keyId)).size === ws.length, "duplicate recipient"),
}).strict();
export type SealedKeyFrame = z.infer<typeof SealedKeyFrameSchema>;

export const SealedInputSchema = z.discriminatedUnion("type", [SealedFrameSchema, SealedKeyFrameSchema]);
export type SealedInput = z.infer<typeof SealedInputSchema>;

/**
 * Companions and hosts receive sealed frames only when they opt in with
 * `include=sealed` and only while the flag is on (a frame still buffered after
 * the flag is turned off is not delivered).
 */
export function sealedOptIn(raw: unknown): boolean {
  return relaySealedEnvelopeEnabled() && typeof raw === "string" && raw.split(",").some(s => s.trim() === SEALED);
}

/** True when a raw request body claims to be a sealed frame (checked before the plaintext schemas). */
export function isSealedBody(body: unknown): boolean {
  const type = (body as { type?: unknown } | null)?.type;
  return typeof type === "string" && SEALED_TYPES.includes(type);
}

export type SealedDirection = "events" | "commands";

// ─── Canonical strings (contract) ───────────────────────────────────────
// Newline-separated; no field may contain a newline (key ids are printable
// ASCII, session ids are server-minted, numbers are decimal).

/** Signed by the sender's ES256 device key to bind its per-session X25519 key. */
export function agreementBindingStatement(keyId: string, agreementPub: string, sessionId: string, epoch: number): string {
  return `braavo.relay.agreement.v1\n${keyId}\n${agreementPub}\n${sessionId}\n${epoch}`;
}

/** HKDF info and GCM associated data for wrapping one epoch's content key to one recipient. */
export function wrapContext(epoch: number, senderKeyId: string, recipientKeyId: string): string {
  return `braavo.relay.sealed.v1/wrap\n${epoch}\n${senderKeyId}\n${recipientKeyId}`;
}

/** HKDF info for the pairwise key a companion uses for its commands to the host. */
export function commandKeyContext(epoch: number, senderKeyId: string, hostKeyId: string): string {
  return `braavo.relay.sealed.v1/commands\n${epoch}\n${senderKeyId}\n${hostKeyId}`;
}

/** HKDF info for the pairwise key the host uses to authenticate its events to one phone. */
export function eventAuthContext(epoch: number, hostKeyId: string, phoneKeyId: string): string {
  return `braavo.relay.sealed.v1/event-auth\n${epoch}\n${hostKeyId}\n${phoneKeyId}`;
}

/** GCM associated data for one sealed frame: binds session, direction, epoch, sender and sender counter. */
export function frameContext(sessionId: string, direction: SealedDirection, epoch: number, senderKeyId: string, ctr: number): string {
  return `braavo.relay.sealed.v1/frame\n${sessionId}\n${direction}\n${epoch}\n${senderKeyId}\n${ctr}`;
}

// ─── Sealed sessions (increment 2) ──────────────────────────────────────
// A sealed session names its host identity key when it registers; from then
// on the relay checks every agreement binding against live, server-enrolled
// identity keys and refuses readable content on that session (no downgrade).

/**
 * Identity key ids on a sealed session say which enrolled key signs:
 * `executor.<computerId>.<keyId>` for the desktop or CLI host
 * (executor_credentials) and `phone.<installationId>.<keyId>` for the lasting
 * key of a phone (phone_installations). None of the parts may contain ".".
 */
export const SEALED_IDENTITY_KINDS = ["executor", "phone"] as const;
export type SealedIdentityKind = (typeof SEALED_IDENTITY_KINDS)[number];
export interface SealedIdentity { kind: SealedIdentityKind; credentialId: string; keyId: string }

const identityPart = /^[A-Za-z0-9_:-]{1,200}$/;
const lowerUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function sealedKid(identity: SealedIdentity): string {
  return `${identity.kind}.${identity.credentialId}.${identity.keyId}`;
}

/** Parse a sealed key id; null when it is not exactly one well-formed identity. */
export function parseSealedKid(kid: string): SealedIdentity | null {
  if (kid.length > MAX_KEY_ID_LEN) return null;
  const parts = kid.split(".");
  if (parts.length !== 3) return null;
  const [kind, credentialId, keyId] = parts as [string, string, string];
  if (!(SEALED_IDENTITY_KINDS as readonly string[]).includes(kind)) return null;
  if (!identityPart.test(credentialId) || !identityPart.test(keyId)) return null;
  if (!lowerUuid.test(credentialId) || (kind === "phone" && !lowerUuid.test(keyId))) return null;
  return { kind: kind as SealedIdentityKind, credentialId, keyId };
}

/** A paired key signed for sealed sessions before increment 4. It no longer counts, and its app is told so. */
export const isPairedKid = (kid: string): boolean => kid.startsWith("device.");

/** Body field `sealed` of POST /relay/sessions: the host's enrolled executor key. */
export const SealedRegistrationSchema = z.object({
  computerId: z.string().regex(lowerUuid),
  keyId: z.string().regex(identityPart),
}).strict().refine(r => sealedKid({ kind: "executor", credentialId: r.computerId, keyId: r.keyId }).length <= MAX_KEY_ID_LEN,
  "key id too long");

/**
 * The only readable approval text a sealed session may send: routing ids stay
 * cleartext so the paired-approval flow works, the real dialog travels sealed
 * as an `approval-dialog` inner event bound to the same actionId and kind.
 */
export const SEALED_APPROVAL_PLACEHOLDER = "Sealed approval: open it on your paired device";
