/**
 * TEST-ONLY reference implementation of the CLIENT side of sealed relay
 * frames (ONY-15). This is the executable spec the CLI, desktop and mobile
 * clients follow; the server never imports it and never holds a private key.
 * Fixed vectors: sealed-v1.json (checked by sealed-contract.test.ts).
 *
 * Keys per session epoch:
 *  - events (host → phones): one random content key, wrapped per paired phone;
 *  - commands (phone → host): a pairwise key from X25519(phone, host), so the
 *    host knows which verified phone sent each command;
 *  - event authentication: a pairwise MAC key per phone, so a phone knows an
 *    event came from the host and not from a sibling phone that holds the same
 *    content key. Clients MUST use it: see sealed-reference-events.ts.
 * Every peer's X25519 key is accepted only with a valid ES256 binding by a
 * device key the receiver already trusts from pairing.
 */
import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, sign, verify, type KeyObject,
} from "node:crypto";
import { z } from "zod";
import { ControlCommandSchema, MAX_ACTION_ID_LEN, SessionEventInputSchema } from "../protocol";
import {
  agreementBindingStatement, commandKeyContext, frameContext, wrapContext, SEALED, SEALED_KEY, SEALED_SUITE,
  type SealedDirection, type SealedFrame, type SealedKeyFrame,
} from "../sealed";

const b64u = (buf: Buffer) => buf.toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export interface AgreementKey { privateKey: KeyObject; pub: string }

/** X25519 key from 32 fixed bytes (vectors) or fresh. */
export function agreementKey(seed?: Buffer): AgreementKey {
  const privateKey = seed
    ? createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" })
    : generateKeyPairSync("x25519").privateKey;
  const pub = createPublicKey(privateKey).export({ format: "jwk" }).x as string;
  return { privateKey, pub };
}

const x25519Pub = (pub: string) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: pub }, format: "jwk" });

export function gcmSeal(key: Buffer, nonce: Buffer, plaintext: Buffer, aad: string): string {
  const c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(aad, "utf8"));
  return b64u(Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]));
}

/** Throws on any authentication failure (wrong key, tampered ct, wrong associated data). */
export function gcmOpen(key: Buffer, nonce: string, ct: string, aad: string): Buffer {
  const raw = unb64u(ct);
  const d = createDecipheriv("aes-256-gcm", key, unb64u(nonce));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]);
}

export function derive(mine: KeyObject, theirsPub: string, sessionId: string, info: string): Buffer {
  const shared = diffieHellman({ privateKey: mine, publicKey: x25519Pub(theirsPub) });
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(sessionId, "utf8"), Buffer.from(info, "utf8"), 32));
}

/** Key-encryption key for wrapping one epoch's content key to one phone. */
export function wrapKey(mine: KeyObject, theirsPub: string, sessionId: string, epoch: number, senderKeyId: string, recipientKeyId: string): Buffer {
  return derive(mine, theirsPub, sessionId, wrapContext(epoch, senderKeyId, recipientKeyId));
}

/** Pairwise key a phone uses for its commands to the host (both sides derive it). */
export function commandKey(mine: KeyObject, theirsPub: string, sessionId: string, epoch: number, phoneKeyId: string, hostKeyId: string): Buffer {
  return derive(mine, theirsPub, sessionId, commandKeyContext(epoch, phoneKeyId, hostKeyId));
}

export function bindAgreement(deviceKey: KeyObject, keyId: string, agreementPub: string, sessionId: string, epoch: number): string {
  return b64u(sign("sha256", Buffer.from(agreementBindingStatement(keyId, agreementPub, sessionId, epoch), "utf8"),
    { key: deviceKey, dsaEncoding: "ieee-p1363" }));
}

export function verifyBinding(devicePub: KeyObject, keyId: string, agreementPub: string, sessionId: string, epoch: number, binding: string): boolean {
  return verify("sha256", Buffer.from(agreementBindingStatement(keyId, agreementPub, sessionId, epoch), "utf8"),
    { key: devicePub, dsaEncoding: "ieee-p1363" }, unb64u(binding));
}

/**
 * Identity key as the server serves it (sealed-peers: uncompressed P-256 hex,
 * the executor_credentials / device_credentials form) to a verify key. A
 * client should pin this per kid on first use and refuse a later change it
 * did not see the owner approve (the server could otherwise swap it).
 */
export function identityKeyFromHex(hex: string): KeyObject {
  if (!/^04[0-9a-f]{128}$/.test(hex)) throw new Error("not an uncompressed P-256 key");
  const raw = Buffer.from(hex, "hex");
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: "jwk" });
}

export interface Peer { keyId: string; device: { privateKey: KeyObject; publicKey: KeyObject }; agreement: AgreementKey }

export function peer(keyId: string): Peer {
  return { keyId, device: generateKeyPairSync("ec", { namedCurve: "P-256" }), agreement: agreementKey() };
}

/** A key frame: the sender's bound agreement key plus (host only) the epoch content key wrapped per phone. */
export function keyFrame(sender: Peer, sessionId: string, epoch: number, contentKey: Buffer | null,
  recipients: Array<{ keyId: string; agreementPub: string }>, nonces?: Buffer[]): SealedKeyFrame {
  return {
    type: SEALED_KEY, v: 1, suite: SEALED_SUITE, epoch,
    sender: {
      keyId: sender.keyId, agreementPub: sender.agreement.pub,
      binding: bindAgreement(sender.device.privateKey, sender.keyId, sender.agreement.pub, sessionId, epoch),
    },
    wraps: contentKey === null ? [] : recipients.map((r, i) => {
      const nonce = nonces?.[i] ?? randomBytes(12);
      const kek = wrapKey(sender.agreement.privateKey, r.agreementPub, sessionId, epoch, sender.keyId, r.keyId);
      return { keyId: r.keyId, nonce: b64u(nonce), ct: gcmSeal(kek, nonce, contentKey, wrapContext(epoch, sender.keyId, r.keyId)) };
    }),
  };
}

/**
 * Accept a peer's agreement key only if its binding verifies against the
 * device key trusted from pairing for exactly that key id. A key frame the
 * relay injects or alters fails here.
 */
export function acceptAgreement(trusted: Map<string, KeyObject>, sessionId: string, frame: SealedKeyFrame): string {
  const { sender, epoch } = frame;
  const devicePub = trusted.get(sender.keyId);
  if (!devicePub || !verifyBinding(devicePub, sender.keyId, sender.agreementPub, sessionId, epoch, sender.binding)) {
    throw new Error("agreement binding does not verify");
  }
  return sender.agreementPub;
}

/** Phone: verify the host's binding, then unwrap its own content key. */
export function openKeyFrame(me: Peer, hostDevicePub: KeyObject, sessionId: string, frame: SealedKeyFrame): Buffer {
  const hostPub = acceptAgreement(new Map([[frame.sender.keyId, hostDevicePub]]), sessionId, frame);
  const wrap = frame.wraps.find(w => w.keyId === me.keyId);
  if (!wrap) throw new Error("no key for this device in this epoch");
  const kek = wrapKey(me.agreement.privateKey, hostPub, sessionId, frame.epoch, frame.sender.keyId, me.keyId);
  return gcmOpen(kek, wrap.nonce, wrap.ct, wrapContext(frame.epoch, frame.sender.keyId, me.keyId));
}

export function sealFrame(key: Buffer, sessionId: string, direction: SealedDirection, epoch: number, senderKeyId: string, ctr: number,
  inner: unknown, nonce: Buffer = randomBytes(12)): SealedFrame {
  return {
    type: SEALED, v: 1, suite: SEALED_SUITE, epoch, kid: senderKeyId, ctr, nonce: b64u(nonce),
    ct: gcmSeal(key, nonce, Buffer.from(JSON.stringify(inner), "utf8"), frameContext(sessionId, direction, epoch, senderKeyId, ctr)),
  };
}

/** The phone's Yes to one exact text; it counts only together with the readable approve. */
export const SealedApproveSchema = z.object({
  type: z.literal("approve"),
  actionId: z.string().min(1).max(MAX_ACTION_ID_LEN),
  dialog: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict();

/**
 * What may travel sealed. Commands: `steer` and the sealed Yes (the readable
 * approve, reject and kill still go to the server, which records and enforces them). Events: content
 * only; `approval-request` and `status` stay cleartext for the same reason.
 */
export function checkInner(direction: SealedDirection, value: unknown): unknown {
  if (direction === "commands") {
    // The sealed Yes names the text by its hash; the readable approve cannot.
    if ((value as { type?: unknown } | null)?.type === "approve") return SealedApproveSchema.parse(value);
    const cmd = ControlCommandSchema.parse(value);
    if (cmd.type !== "steer") throw new Error("only steer and a sealed approve may be sealed");
    return cmd;
  }
  const ev = SessionEventInputSchema.parse(value);
  if (ev.type === "approval-request" || ev.type === "status") throw new Error("control events stay cleartext");
  return ev;
}

/**
 * Receiver. `keyFor(epoch, kid)` returns the key a verified sender uses in that
 * epoch, or undefined. `currentEpoch()` is the receiver's OWN view of the
 * epoch: the host's after it rotates, the phone's after it opens the newest key
 * frame. Frames from older epochs are refused from the moment of rotation, so
 * a phone left out of a new epoch cannot keep writing with its old key, even
 * before any other phone has written. Counters must rise per (epoch, sender);
 * a sender that loses its counter (app restart) announces a new agreement key,
 * so its command key is new too and the host starts a new receiver for it.
 */
export function receiver(sessionId: string, direction: SealedDirection,
  keyFor: (epoch: number, kid: string) => Buffer | undefined, currentEpoch: () => number) {
  const last = new Map<string, number>();
  return (frame: SealedFrame): unknown => {
    if (frame.epoch < currentEpoch()) throw new Error("retired epoch");
    const key = keyFor(frame.epoch, frame.kid);
    if (!key) throw new Error("unknown sender or epoch");
    const slot = `${frame.epoch}|${frame.kid}`;
    if (frame.ctr <= (last.get(slot) ?? 0)) throw new Error("replayed or reordered frame");
    const plain = gcmOpen(key, frame.nonce, frame.ct, frameContext(sessionId, direction, frame.epoch, frame.kid, frame.ctr));
    const inner = checkInner(direction, JSON.parse(plain.toString("utf8")));
    last.set(slot, frame.ctr);
    return inner;
  };
}
