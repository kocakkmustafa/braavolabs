/**
 * TEST-ONLY reference for authenticated sealed EVENTS (ONY-15, host → phones).
 *
 * The plaintext of every sealed event frame is
 *   {"p": <JSON text of the inner event>, "m": {<phone kid>: <MAC>}}
 * GCM alone proves only "someone who holds the epoch key", and every paired
 * phone does; the MAC proves the host. Fixed vector: `authenticatedEvent` in
 * sealed-v1.json. Design: docs/relay-sealed-envelope.md.
 */
import { createHash, createHmac, timingSafeEqual, type KeyObject } from "node:crypto";
import { z } from "zod";
import { MAX_ACTION_ID_LEN, MAX_ACTION_KIND_LEN, MAX_TEXT_LEN } from "../protocol";
import { eventAuthContext, frameContext, MAX_WRAPS, type SealedFrame } from "../sealed";
import { checkInner, derive, gcmOpen, sealFrame } from "./sealed-reference";

/**
 * The real text of an approval. The relay carries the same `actionId` and
 * `kind` in the clear with a fixed placeholder; the phone offers Approve only
 * when it holds an authenticated dialog whose both fields equal the clear ones.
 */
export const APPROVAL_DIALOG = "approval-dialog";
export const ApprovalDialogSchema = z.object({
  type: z.literal(APPROVAL_DIALOG),
  actionId: z.string().min(1).max(MAX_ACTION_ID_LEN),
  kind: z.string().min(1).max(MAX_ACTION_KIND_LEN),
  dialogText: z.string().min(1).max(MAX_TEXT_LEN),
}).strict();

/** The host confirms earlier events to a phone that joined after they were sent. */
export const VOUCH = "vouch";
export const MAX_VOUCHED = 250;
export const VouchSchema = z.object({
  type: z.literal(VOUCH),
  frames: z.array(z.object({
    ctr: z.number().int().min(1),
    digest: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  }).strict()).max(MAX_VOUCHED),
}).strict();

type Inner = { type: string };

/** Content events of the relay protocol, plus the two that exist only sealed. */
export function checkEvent(value: unknown): Inner {
  const type = (value as { type?: unknown } | null)?.type;
  if (type === APPROVAL_DIALOG) return ApprovalDialogSchema.parse(value);
  if (type === VOUCH) return VouchSchema.parse(value);
  return checkInner("events", value) as Inner;
}

const EnvelopeSchema = z.object({
  p: z.string().min(1),
  m: z.record(z.string(), z.string().regex(/^[A-Za-z0-9_-]{22}$/)).refine(m => Object.keys(m).length <= MAX_WRAPS),
}).strict();

/** Pairwise key the host uses to authenticate its events to one phone (both sides derive it). */
export function eventAuthKey(mine: KeyObject, theirsPub: string, sessionId: string, epoch: number, hostKeyId: string, phoneKeyId: string): Buffer {
  return derive(mine, theirsPub, sessionId, eventAuthContext(epoch, hostKeyId, phoneKeyId));
}

/** SHA-256 over the frame's associated data, a newline and the payload text. */
export function eventDigest(sessionId: string, epoch: number, hostKeyId: string, ctr: number, payload: string): Buffer {
  return createHash("sha256").update(`${frameContext(sessionId, "events", epoch, hostKeyId, ctr)}\n${payload}`, "utf8").digest();
}

/** First 16 bytes of HMAC-SHA256(event authentication key, digest), base64url. */
export function eventMac(authKey: Buffer, digest: Buffer): string {
  return createHmac("sha256", authKey).update(digest).digest().subarray(0, 16).toString("base64url");
}

export function sealEvent(contentKey: Buffer, phones: ReadonlyMap<string, Buffer>, sessionId: string, epoch: number, hostKeyId: string,
  ctr: number, inner: unknown, nonce?: Buffer): { frame: SealedFrame; digest: string } {
  const p = JSON.stringify(checkEvent(inner));
  const digest = eventDigest(sessionId, epoch, hostKeyId, ctr, p);
  const m = Object.fromEntries([...phones].map(([kid, key]) => [kid, eventMac(key, digest)]));
  return { frame: sealFrame(contentKey, sessionId, "events", epoch, hostKeyId, ctr, { p, m }, nonce), digest: digest.toString("base64url") };
}

export interface ShownEvent { ctr: number; event: Inner }

/**
 * Phone side for one epoch. Returns the events that may be shown now, in
 * order. A frame without a valid MAC for this phone is never shown and never
 * moves the counter (a sibling could otherwise block the host by sending a
 * high one); it waits, bounded, until an authenticated vouch names its digest.
 */
export function eventReceiver(sessionId: string, epoch: number, hostKeyId: string, me: string, contentKey: Buffer, authKey: Buffer) {
  let last = 0;
  const waiting = new Map<string, { ctr: number; p: string }>();
  const shown = new Set<number>();
  return (frame: SealedFrame): ShownEvent[] => {
    if (frame.epoch !== epoch || frame.kid !== hostKeyId) throw new Error("unknown sender or epoch");
    const plain = gcmOpen(contentKey, frame.nonce, frame.ct, frameContext(sessionId, "events", epoch, hostKeyId, frame.ctr));
    const { p, m } = EnvelopeSchema.parse(JSON.parse(plain.toString("utf8")));
    const digest = eventDigest(sessionId, epoch, hostKeyId, frame.ctr, p);
    const want = Buffer.from(eventMac(authKey, digest));
    const got = Buffer.from(Object.hasOwn(m, me) ? m[me]! : "");
    if (got.length !== want.length || !timingSafeEqual(got, want)) {
      if (shown.has(frame.ctr)) return [];
      waiting.set(digest.toString("base64url"), { ctr: frame.ctr, p });
      if (waiting.size > 2 * MAX_VOUCHED) waiting.delete(waiting.keys().next().value!);
      return [];
    }
    if (frame.ctr <= last) throw new Error("replayed or reordered frame");
    const inner = checkEvent(JSON.parse(p));
    last = frame.ctr;
    shown.add(frame.ctr);
    if (inner.type !== VOUCH) return [{ ctr: frame.ctr, event: inner }];
    const out: ShownEvent[] = [];
    for (const v of [...(inner as z.infer<typeof VouchSchema>).frames].sort((a, b) => a.ctr - b.ctr)) {
      const held = waiting.get(v.digest);
      if (!held || held.ctr !== v.ctr || v.ctr >= frame.ctr || shown.has(v.ctr)) continue;
      waiting.delete(v.digest);
      shown.add(v.ctr);
      const event = checkEvent(JSON.parse(held.p));
      if (event.type !== VOUCH) out.push({ ctr: v.ctr, event });
    }
    return out;
  };
}
