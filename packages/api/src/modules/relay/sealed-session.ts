/**
 * Sealed sessions (ONY-15 increments 2 and 4, BRA-506). Behind RELAY_SEALED_ENVELOPE (OFF).
 *
 * Identity keys are the ones the server already enrols, with proof of
 * possession and permanent revocation; no new table:
 *  - host (desktop or CLI): its executor key, executor_credentials;
 *  - phone: its lasting key, phone_installations. It lives as long as the login
 *    it was enrolled in, and ends with it, with its removal or with the paired
 *    key that vouched for it.
 * Both rules are in media/caller-identity.ts (liveCallerKey, livePhoneKeys).
 *
 * The relay verifies agreement bindings only as a gate: it holds public keys
 * and never a private key, and clients still verify every binding themselves.
 * The gate keeps revoked or foreign keys out of a sealed session's streams, and
 * stops content that a removed phone could still open.
 * The credential stores are loaded on first use, so the relay router (and its
 * tests) keep loading without a database configuration.
 */
import { redis } from "../../lib/redis";
import { verifyStatement } from "../run/executor-contract";
import {
  agreementBindingStatement, isPairedKid, parseSealedKid, sealedKid, MAX_WRAPS,
  type SealedDirection, type SealedInput, type SealedKeyFrame,
} from "./sealed";
import type { SessionRecord } from "./relay.core";

/** `pushSessionId`: the login of the request. A phone's key counts only in its own. */
type Actor = { tenantId: string; userId: string; pushSessionId?: string };

export interface SealedPeer { kid: string; publicKey: string }
interface LivePhone extends SealedPeer { login: string }

/** Why a sealed frame is refused (409). The codes tell the computer what to do; see the design, "Refusals". */
export type SealedRefusal = "refused" | "SEALED_READERS_CHANGED" | "LASTING_KEY_REQUIRED";

/** Current public key (uncompressed P-256 hex) of a live host named by a sealed key id, or null. */
export async function liveHostKey(actor: Actor, kid: string): Promise<string | null> {
  const identity = parseSealedKid(kid);
  if (identity?.kind !== "executor") return null;
  const { liveCallerKey } = await import("../media/caller-identity");
  return liveCallerKey(actor, { kind: "executor", credentialId: identity.credentialId, keyId: identity.keyId });
}

/** The owner's live phones, newest enrolment first, at most MAX_WRAPS (a host key frame wraps for at most that many). */
async function livePhones(actor: Actor): Promise<LivePhone[]> {
  const { livePhoneKeys } = await import("../media/caller-identity");
  return (await livePhoneKeys({ tenantId: actor.tenantId, userId: actor.userId }, MAX_WRAPS)).map(p => ({
    kid: sealedKid({ kind: "phone", credentialId: p.installationId, keyId: p.keyId }), publicKey: p.publicKey, login: p.pushSession,
  }));
}
const ofLogin = (phones: LivePhone[], actor: Actor) =>
  actor.pushSessionId ? phones.find(p => p.login === actor.pushSessionId) : undefined;

/** May this login read sealed frames? Only the login of a live phone; asked at every read, never cached. */
export const mayReadSealed = async (actor: Actor): Promise<boolean> => ofLogin(await livePhones(actor), actor) !== undefined;

/** The phones the host may wrap for, and which of them is asking (null: none, the caller's login has no live key). */
export async function phonePeers(actor: Actor): Promise<{ phones: SealedPeer[]; you: string | null }> {
  const phones = await livePhones(actor);
  return { phones: phones.map(({ kid, publicKey }) => ({ kid, publicKey })), you: ofLogin(phones, actor)?.kid ?? null };
}

const bindingVerifies = (publicKey: string, sessionId: string, frame: SealedKeyFrame) =>
  verifyStatement(publicKey, frame.sender.binding,
    agreementBindingStatement(frame.sender.keyId, frame.sender.agreementPub, sessionId, frame.epoch));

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
  if (await liveHostKey(actor, hostKid) === null) return false;
  if (hostLiveUntil.size >= 10_000) hostLiveUntil.clear();
  hostLiveUntil.set(slot, now + HOST_LIVE_CACHE_MS);
  return true;
}

// ── who can open an epoch ───────────────────────────────────────────────
// Key ids only, never a key. An epoch starts with no reader, and Redis has no
// empty set, so one fixed member tells "no reader" from "note lost". Members
// are only added: whoever once got the content key of an epoch still has it.

const READERS_TTL_SECONDS = 3_600; // the host repeats its key frame every 20 minutes
const NOTED = "*"; // no key id: those have three parts
const REDIS_TIMEOUT_MS = 1_500; // the shared client queues commands while offline
const readersKey = (r: SessionRecord, epoch: number) => `relay:sess:readers:${r.tenantId}:${r.sessionId}:${epoch}`;

async function answered<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_ok, fail) => {
      timer = setTimeout(() => fail(new Error("Redis did not answer")), REDIS_TIMEOUT_MS);
    })]);
  } finally { clearTimeout(timer); }
}

async function noteReaders(record: SessionRecord, epoch: number, kids: string[]): Promise<void> {
  const key = readersKey(record, epoch);
  const done = await answered(redis.multi().sadd(key, NOTED, ...kids).expire(key, READERS_TTL_SECONDS).exec());
  if (!done || done.some(([error]) => error)) throw new Error("The readers could not be noted");
}

/** Every phone that holds this epoch's content key is still live. False also when the note is gone. */
async function readersLive(actor: Actor, record: SessionRecord, epoch: number): Promise<boolean> {
  const noted = await answered(redis.smembers(readersKey(record, epoch)));
  if (!noted.includes(NOTED)) return false;
  const readers = noted.filter(kid => kid !== NOTED);
  if (!readers.length) return true;
  const live = new Set((await livePhones(actor)).map(p => p.kid));
  return readers.every(kid => live.has(kid));
}

/**
 * May this frame enter this sealed session's stream? Null: yes. Events come
 * only from the registered host key; commands only from a live phone in its own
 * login. A key frame's binding must verify against the sender's live identity
 * key. A host key frame may wrap only for live phones, and content passes only
 * while every phone that can open it is live. Throws when Redis cannot be read.
 */
export async function admitSealedFrame(actor: Actor, record: SessionRecord, direction: SealedDirection,
  frame: SealedInput): Promise<SealedRefusal | null> {
  const hostKid = record.sealed?.hostKid;
  if (!hostKid) return "refused";
  const sender = frame.type === "sealed" ? frame.kid : frame.sender.keyId;
  if (direction === "events" ? sender !== hostKid : parseSealedKid(sender)?.kind !== "phone") {
    return direction === "commands" && isPairedKid(sender) ? "LASTING_KEY_REQUIRED" : "refused";
  }
  // A revoked host key ends the session's sealed traffic both ways: a stolen
  // computer can neither publish nor receive (briefly cached for busy streams).
  if (!await hostLive(actor, hostKid)) return "refused";
  if (direction === "commands") {
    const phone = ofLogin(await livePhones(actor), actor);
    if (phone?.kid !== sender) return "refused";
    return frame.type === "sealed" || await bindingVerifies(phone.publicKey, record.sessionId, frame) ? null : "refused";
  }
  if (frame.type === "sealed") return await readersLive(actor, record, frame.epoch) ? null : "SEALED_READERS_CHANGED";
  // Not from the cache: a key frame is rare, and it is what lets phones in.
  const hostKey = await liveHostKey(actor, hostKid);
  if (!hostKey || !await bindingVerifies(hostKey, record.sessionId, frame)) return "refused";
  const kids = frame.wraps.map(w => w.keyId);
  if (kids.some(kid => parseSealedKid(kid)?.kind !== "phone")) return "refused";
  if (kids.length) {
    const live = new Set((await livePhones(actor)).map(p => p.kid));
    if (!kids.every(kid => live.has(kid))) return "SEALED_READERS_CHANGED";
  }
  // Before the frame is published: a key that is out without a note could not be taken back.
  await noteReaders(record, frame.epoch, kids);
  return null;
}
