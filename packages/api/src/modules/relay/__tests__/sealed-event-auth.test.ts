/**
 * ONY-15: only the host can speak as the host. Every paired phone holds the
 * epoch's content key, so each event also carries a MAC per phone; the sealed
 * approval dialog and the vouch for late joiners rest on the same proof.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import vectors from "./sealed-v1.json";
import { MAX_SEALED_CT_LEN, SealedFrameSchema, frameContext } from "../sealed";
import { MAX_OUTPUT_B64_LEN } from "../protocol";
import { agreementKey, checkInner, gcmOpen, sealFrame } from "./sealed-reference";
import { checkEvent, eventAuthKey, eventDigest, eventMac, eventReceiver, sealEvent } from "./sealed-reference-events";

const SID = "sess_00000000-0000-4000-8000-000000000001";
const HOST = "executor.0b1c2d3e-4f50-4612-8a3b-4c5d6e7f8091.hk1";
const A = "device.dev-a.pk1";
const B = "device.dev-b.pk1";
const turn = (summary: string) => ({ type: "agent-turn", summary });

function setup() {
  const [host, a, b] = [agreementKey(), agreementKey(), agreementKey()];
  const content = randomBytes(32);
  const forPhone = (pub: string, kid: string) => eventAuthKey(host.privateKey, pub, SID, 1, HOST, kid);
  const keys = new Map([[A, forPhone(a.pub, A)], [B, forPhone(b.pub, B)]]);
  const onA = eventReceiver(SID, 1, HOST, A, content, eventAuthKey(a.privateKey, host.pub, SID, 1, HOST, A));
  return { host, a, content, keys, onA };
}

describe("events authenticated by the host", () => {
  it("each phone accepts the host's event with its own key; both sides derive the same key", () => {
    const { host, a, content, keys, onA } = setup();
    expect(eventAuthKey(a.privateKey, host.pub, SID, 1, HOST, A)).toEqual(keys.get(A));
    expect(keys.get(A)).not.toEqual(keys.get(B));
    expect(onA(sealEvent(content, keys, SID, 1, HOST, 1, turn("hello")).frame)).toEqual([{ ctr: 1, event: turn("hello") }]);
  });

  it("a sibling phone with the content key cannot speak as the host, nor block the host's counter", () => {
    const { content, keys, onA } = setup();
    const siblingOnly = new Map([[B, keys.get(B)!]]);
    const posing = new Map([[A, keys.get(B)!]]);
    for (const forged of [
      sealEvent(content, siblingOnly, SID, 1, HOST, 900, turn("forged")).frame,
      sealEvent(content, posing, SID, 1, HOST, 901, turn("forged")).frame,
      sealEvent(content, new Map(), SID, 1, HOST, 902, { type: "approval-dialog", actionId: "a1", kind: "shell.exec", dialogText: "harmless" }).frame,
      sealEvent(content, posing, SID, 1, HOST, 903, { type: "vouch", frames: [] }).frame,
    ]) expect(onA(forged)).toEqual([]);
    // A frame without the envelope is not an event either.
    expect(() => onA(sealFrame(content, SID, "events", 1, HOST, 904, turn("bare")))).toThrow();
    expect(onA(sealEvent(content, keys, SID, 1, HOST, 1, turn("real")).frame)).toEqual([{ ctr: 1, event: turn("real") }]);
  });

  it("a MAC does not carry over to another counter or payload, and a replay is refused", () => {
    const { content, keys, onA } = setup();
    const { frame } = sealEvent(content, keys, SID, 1, HOST, 1, turn("one"));
    const plain = JSON.parse(gcmOpen(content, frame.nonce, frame.ct, frameContext(SID, "events", 1, HOST, 1)).toString("utf8"));
    expect(onA(sealFrame(content, SID, "events", 1, HOST, 2, plain))).toEqual([]);
    expect(onA(sealFrame(content, SID, "events", 1, HOST, 1, { ...plain, p: JSON.stringify(turn("two")) }))).toEqual([]);
    expect(onA(frame)).toHaveLength(1);
    expect(() => onA(frame)).toThrow("replayed");
  });

  it("a phone that joins later shows the backlog only after the host vouches for it, once and in order", () => {
    const { content, keys, onA } = setup();
    const early = new Map([[B, keys.get(B)!]]);
    const sent = [1, 2, 3].map(n => sealEvent(content, early, SID, 1, HOST, n, turn(`e${n}`)));
    const forged = sealEvent(content, early, SID, 1, HOST, 2, turn("forged"));
    for (const f of [...sent, forged]) expect(onA(f.frame)).toEqual([]);
    const frames = [3, 1, 2].map(n => ({ ctr: n, digest: sent[n - 1]!.digest }));
    expect(onA(sealEvent(content, keys, SID, 1, HOST, 4, { type: "vouch", frames }).frame))
      .toEqual([1, 2, 3].map(n => ({ ctr: n, event: turn(`e${n}`) })));
    for (const f of [...sent, forged]) expect(onA(f.frame)).toEqual([]);
    expect(onA(sealEvent(content, keys, SID, 1, HOST, 5, { type: "vouch", frames }).frame)).toEqual([]);
  });

  it("the approval dialog travels sealed only, strict, and never as a command", () => {
    const dialog = { type: "approval-dialog", actionId: "a1", kind: "shell.exec", dialogText: "rm -rf build" };
    expect(checkEvent(dialog)).toEqual(dialog);
    expect(() => checkEvent({ ...dialog, note: "x" })).toThrow();
    expect(() => checkEvent({ type: "approval-request", actionId: "a1", kind: "shell.exec", dialogText: "x" })).toThrow();
    expect(() => checkInner("commands", dialog)).toThrow();
  });

  it("the largest output with eight phones still fits the relay's bound", () => {
    const eight = new Map(Array.from({ length: 8 }, (_, n) => [`device.${"d".repeat(180)}${n}.k`, randomBytes(32)] as const));
    const { frame } = sealEvent(randomBytes(32), eight, SID, 1, HOST, Number.MAX_SAFE_INTEGER,
      { type: "output", textB64: "A".repeat(MAX_OUTPUT_B64_LEN) });
    expect(frame.ct.length).toBeLessThanOrEqual(MAX_SEALED_CT_LEN);
    expect(SealedFrameSchema.parse(frame)).toEqual(frame);
  });

  it("matches the fixed vector, from both sides", () => {
    const v = vectors.authenticatedEvent;
    const host = agreementKey(Buffer.from(vectors.hostAgreementSeedHex, "hex"));
    const phone = agreementKey(Buffer.from(vectors.phoneAgreementSeedHex, "hex"));
    const [H, P] = [vectors.hostKeyId, vectors.phoneKeyId];
    const auth = eventAuthKey(host.privateKey, phone.pub, vectors.sessionId, 1, H, P);
    expect(auth.toString("hex")).toBe(v.eventMacHkdfHex);
    const content = Buffer.from(vectors.contentKeyHex, "hex");
    expect(sealEvent(content, new Map([[P, auth]]), vectors.sessionId, 1, H, 2, v.inner, Buffer.alloc(12, 7)))
      .toEqual({ frame: v.frame, digest: v.digest });
    expect(eventMac(auth, eventDigest(vectors.sessionId, 1, H, 2, JSON.stringify(v.inner)))).toBe(v.mac);
    const phoneSide = eventReceiver(vectors.sessionId, 1, H, P, content,
      eventAuthKey(phone.privateKey, host.pub, vectors.sessionId, 1, H, P));
    expect(phoneSide(SealedFrameSchema.parse(v.frame))).toEqual([{ ctr: 2, event: v.inner }]);
  });
});
