/**
 * Sealed sessions (ONY-15 increment 2, BRA-506). Behind RELAY_SEALED_ENVELOPE (OFF).
 *
 * Identity keys are the ones the server already enrols, with proof of
 * possession and permanent revocation; no new table (schema batch 2):
 *  - host (desktop or CLI): its executor key, executor_credentials;
 *  - phone: its paired device key, device_credentials.
 * Both are read through media/caller-identity.ts's liveCallerKey, the one
 * liveness rule for these keys (eligible owner; phone enrolled with both
 * pairing sessions live; executor unrevoked while the executor contract is on).
 *
 * The relay verifies agreement bindings only as a gate: it holds public keys
 * and never a private key, and clients still verify every binding themselves.
 * The gate keeps revoked or foreign keys out of a sealed session's streams.
 * The credential stores are loaded on first use, so the relay router (and its
 * tests) keep loading without a database configuration.
 */
import { verifyStatement } from "../run/executor-contract";
import {
  agreementBindingStatement, parseSealedKid, sealedKid, MAX_WRAPS,
  type SealedDirection, type SealedInput, type SealedKeyFrame,
} from "./sealed";
import type { SessionRecord } from "./relay.core";

type Actor = { tenantId: string; userId: string };

/** Current public key (uncompressed P-256 hex) of a live identity named by a sealed key id, or null. */
export async function liveSealedKey(actor: Actor, kid: string): Promise<string | null> {
  const identity = parseSealedKid(kid);
  if (!identity) return null;
  const { liveCallerKey } = await import("../media/caller-identity");
  return liveCallerKey(actor, { kind: identity.kind, credentialId: identity.credentialId, keyId: identity.keyId });
}

async function bindingVerifies(actor: Actor, sessionId: string, frame: SealedKeyFrame): Promise<boolean> {
  const publicKey = await liveSealedKey(actor, frame.sender.keyId);
  if (!publicKey) return false;
  return verifyStatement(publicKey, frame.sender.binding,
    agreementBindingStatement(frame.sender.keyId, frame.sender.agreementPub, sessionId, frame.epoch));
}

const isDevice = (kid: string) => parseSealedKid(kid)?.kind === "device";

/**
 * Host liveness for every sealed frame. Content events can be many per second,
 * so a positive answer is reused for at most HOST_LIVE_CACHE_MS per process;
 * a revoked host is refused from then on. Negative answers are never cached.
 */
export const HOST_LIVE_CACHE_MS = 5_000;
const hostLiveUntil = new Map<string, number>();
async function hostLive(actor: Actor, hostKid: string): Promise<boolean> {
  const slot = `${actor.tenantId}|${actor.userId}|${hostKid}`;
  const now = Date.now();
  if ((hostLiveUntil.get(slot) ?? 0) > now) return true;
  hostLiveUntil.delete(slot);
  if (await liveSealedKey(actor, hostKid) === null) return false;
  if (hostLiveUntil.size >= 10_000) hostLiveUntil.clear();
  hostLiveUntil.set(slot, now + HOST_LIVE_CACHE_MS);
  return true;
}

/**
 * May this frame enter this sealed session's stream? Events come only from
 * the registered host key; commands only from a live paired phone. A key
 * frame's binding must verify against the sender's live identity key, and a
 * host key frame may wrap only for live paired phones.
 */
export async function admitSealedFrame(actor: Actor, record: SessionRecord, direction: SealedDirection,
  frame: SealedInput): Promise<boolean> {
  const hostKid = record.sealed?.hostKid;
  if (!hostKid) return false;
  const sender = frame.type === "sealed" ? frame.kid : frame.sender.keyId;
  if (direction === "events" ? sender !== hostKid : !isDevice(sender)) return false;
  // A revoked host key ends the session's sealed traffic both ways: a stolen
  // computer can neither publish nor receive (briefly cached for busy streams).
  if (!await hostLive(actor, hostKid)) return false;
  if (frame.type === "sealed") {
    // Host content is bound to the host key by its key frame; a phone's command
    // must still come from a live phone (revocation takes effect at once).
    return direction === "events" || await liveSealedKey(actor, sender) !== null;
  }
  if (!await bindingVerifies(actor, record.sessionId, frame)) return false;
  for (const wrap of frame.wraps) {
    if (!isDevice(wrap.keyId) || await liveSealedKey(actor, wrap.keyId) === null) return false;
  }
  return true;
}

export interface SealedPeer { kid: string; publicKey: string }

/**
 * The owner's live paired phones, newest enrolment first, at most MAX_WRAPS
 * (a host key frame wraps for at most that many). The host reads this at
 * every epoch start; each entry passes the same liveness rule as above.
 */
export async function livePhonePeers(actor: Actor): Promise<SealedPeer[]> {
  const { pairingAuthority } = await import("../../lib/device-credential-store");
  const authority = pairingAuthority();
  if (!authority) return [];
  const { tenantId, userId } = actor;
  const candidates = await authority(tx => tx.deviceCredential.findMany({
    where: { tenantId, userId, enrolledAt: { not: null, lte: new Date() }, revokedAt: null },
    select: { deviceId: true, keyId: true },
    orderBy: { enrolledAt: "desc" },
    take: 32,
  }));
  const peers: SealedPeer[] = [];
  for (const c of candidates) {
    if (peers.length >= MAX_WRAPS) break;
    const kid = sealedKid({ kind: "device", credentialId: c.deviceId, keyId: c.keyId });
    if (!parseSealedKid(kid)) continue;
    const publicKey = await liveSealedKey(actor, kid);
    if (publicKey) peers.push({ kid, publicKey });
  }
  return peers;
}
