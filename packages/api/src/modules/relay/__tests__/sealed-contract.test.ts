/**
 * ONY-15 sealed frame contract: schemas (only routing metadata next to the
 * ciphertext) and the fixed v1 vectors the CLI, desktop and mobile clients
 * must reproduce (sealed-v1.json).
 */
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { describe, expect, it, vi, afterEach } from "vitest";
import vectors from "./sealed-v1.json";
import {
  parseSealedKid, sealedKid, isSealedBody, sealedOptIn, SealedFrameSchema, SealedInputSchema, SealedKeyFrameSchema, MAX_SEALED_CT_LEN,
} from "../sealed";
import {
  identityKeyFromHex, acceptAgreement, agreementKey, checkInner, commandKey, keyFrame, openKeyFrame, receiver, sealFrame, verifyBinding, wrapKey,
} from "./sealed-reference";
import { SessionEventInputSchema, ControlCommandSchema } from "../protocol";

const hex = (s: string) => Buffer.from(s, "hex");

describe("sealed frame schemas", () => {
  const frame = sealFrame(randomBytes(32), "sess_x", "events", 1, "host-1", 1, { type: "agent-turn", summary: "x" });
  afterEach(() => vi.unstubAllEnvs());

  it("accepts well-formed sealed and key frames", () => {
    expect(SealedFrameSchema.parse(frame)).toEqual(frame);
    expect(SealedKeyFrameSchema.parse(vectors.hostKeyFrame)).toEqual(vectors.hostKeyFrame);
    expect(SealedKeyFrameSchema.parse(vectors.phoneKeyFrame)).toEqual(vectors.phoneKeyFrame);
    expect(SealedInputSchema.parse(vectors.eventFrame)).toEqual(vectors.eventFrame);
    expect(SealedInputSchema.parse(vectors.commandFrame)).toEqual(vectors.commandFrame);
  });

  it("rejects any readable field next to the ciphertext", () => {
    for (const extra of [{ summary: "leak" }, { dialogText: "leak" }, { textB64: "bGVhaw" }, { message: "leak" }, { actionId: "a1" }]) {
      expect(SealedFrameSchema.safeParse({ ...frame, ...extra }).success).toBe(false);
    }
    expect(SealedKeyFrameSchema.safeParse({ ...vectors.hostKeyFrame, label: "leak" }).success).toBe(false);
    expect(SealedKeyFrameSchema.safeParse({ ...vectors.hostKeyFrame, sender: { ...vectors.hostKeyFrame.sender, name: "leak" } }).success).toBe(false);
  });

  it("bounds sizes and encodings", () => {
    expect(SealedFrameSchema.safeParse({ ...frame, ct: "A".repeat(MAX_SEALED_CT_LEN + 1) }).success).toBe(false);
    expect(SealedFrameSchema.safeParse({ ...frame, ct: "not base64url!" }).success).toBe(false);
    expect(SealedFrameSchema.safeParse({ ...frame, nonce: "AAAA" }).success).toBe(false);
    expect(SealedFrameSchema.safeParse({ ...frame, ctr: 0 }).success).toBe(false);
    expect(SealedFrameSchema.safeParse({ ...frame, v: 2 }).success).toBe(false);
    expect(SealedFrameSchema.safeParse({ ...frame, suite: "none" }).success).toBe(false);
    expect(SealedFrameSchema.safeParse({ ...frame, kid: "a b" }).success).toBe(false);
    const { kid: _k, ...noKid } = frame;
    expect(SealedFrameSchema.safeParse(noKid).success).toBe(false);
    const wraps = Array.from({ length: 9 }, (_, i) => ({ ...vectors.hostKeyFrame.wraps[0], keyId: `k${i}` }));
    expect(SealedKeyFrameSchema.safeParse({ ...vectors.hostKeyFrame, wraps }).success).toBe(false);
    const dup = [vectors.hostKeyFrame.wraps[0], vectors.hostKeyFrame.wraps[0]];
    expect(SealedKeyFrameSchema.safeParse({ ...vectors.hostKeyFrame, wraps: dup }).success).toBe(false);
    expect(SealedKeyFrameSchema.safeParse({ ...vectors.hostKeyFrame, sender: { ...vectors.hostKeyFrame.sender, keyId: "a\nb" } }).success).toBe(false);
  });

  it("is never accepted by the plaintext schemas; opt-in only while the flag is on", () => {
    expect(isSealedBody(frame)).toBe(true);
    expect(isSealedBody({ type: "status" })).toBe(false);
    expect(isSealedBody(null)).toBe(false);
    expect(SessionEventInputSchema.safeParse(frame).success).toBe(false);
    expect(ControlCommandSchema.safeParse(vectors.commandFrame).success).toBe(false);
    expect(sealedOptIn("sealed")).toBe(false); // flag unset
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "true");
    expect(sealedOptIn("panel-snapshot, sealed")).toBe(true);
    expect(sealedOptIn("panel-snapshot")).toBe(false);
    expect(sealedOptIn(["sealed"])).toBe(false);
  });

  it("only content travels sealed: approve, reject, kill, approval-request and status stay cleartext", () => {
    expect(checkInner("commands", { type: "steer", message: "hi" })).toEqual({ type: "steer", message: "hi" });
    const yes = { type: "approve", actionId: "a1", dialog: "A".repeat(43) };
    expect(checkInner("commands", yes)).toEqual(yes);
    for (const bad of [{ ...yes, dialog: undefined }, { ...yes, dialog: "text" }, { ...yes, note: "x" }]) expect(() => checkInner("commands", bad)).toThrow();
    for (const cmd of [{ type: "approve", actionId: "a1" }, { type: "reject", actionId: "a1" }, { type: "kill" }]) {
      expect(() => checkInner("commands", cmd)).toThrow();
    }
    expect(() => checkInner("events", { type: "status", state: "ended" })).toThrow();
    expect(() => checkInner("events", { type: "approval-request", actionId: "a1", kind: "shell.exec", dialogText: "run?" })).toThrow();
    expect(() => checkInner("events", { type: "agent-turn", summary: "ok", extra: 1 })).not.toThrow();
    expect(() => checkInner("events", { type: "nope" })).toThrow();
  });
});

describe("sealed-v1.json contract vectors", () => {
  const host = agreementKey(hex(vectors.hostAgreementSeedHex));
  const phone = agreementKey(hex(vectors.phoneAgreementSeedHex));
  const hostDevice = createPublicKey({ key: vectors.hostDevicePublicJwk, format: "jwk" });
  const phoneDevice = createPublicKey({ key: vectors.phoneDevicePublicJwk, format: "jwk" });
  const { sessionId, epoch, hostKeyId: H, phoneKeyId: P } = vectors;

  it("reproduces agreement keys, the key-encryption key and the command key from both sides", () => {
    expect(host.pub).toBe(vectors.hostAgreementPub);
    expect(phone.pub).toBe(vectors.phoneAgreementPub);
    expect(wrapKey(host.privateKey, phone.pub, sessionId, epoch, H, P).toString("hex")).toBe(vectors.kekHex);
    expect(wrapKey(phone.privateKey, host.pub, sessionId, epoch, H, P).toString("hex")).toBe(vectors.kekHex);
    expect(commandKey(phone.privateKey, host.pub, sessionId, epoch, P, H).toString("hex")).toBe(vectors.commandKdfHex);
    expect(commandKey(host.privateKey, phone.pub, sessionId, epoch, P, H).toString("hex")).toBe(vectors.commandKdfHex);
  });

  it("reproduces the wrap and both sealed frames byte for byte", () => {
    const fakeHost = { keyId: H, device: generateKeyPairSync("ec", { namedCurve: "P-256" }), agreement: host };
    const kf = keyFrame(fakeHost, sessionId, epoch, hex(vectors.contentKeyHex), [{ keyId: P, agreementPub: phone.pub }], [Buffer.alloc(12, 4)]);
    expect(kf.wraps).toEqual(vectors.hostKeyFrame.wraps);
    expect(sealFrame(hex(vectors.contentKeyHex), sessionId, "events", epoch, H, 1, vectors.inner, Buffer.alloc(12, 5))).toEqual(vectors.eventFrame);
    expect(sealFrame(hex(vectors.commandKdfHex), sessionId, "commands", epoch, P, 1, vectors.command, Buffer.alloc(12, 6))).toEqual(vectors.commandFrame);
  });

  it("phone opens the host's event; host verifies the phone's key and opens its command", () => {
    const me = { keyId: P, device: generateKeyPairSync("ec", { namedCurve: "P-256" }), agreement: phone };
    const key = openKeyFrame(me, hostDevice, sessionId, SealedKeyFrameSchema.parse(vectors.hostKeyFrame));
    expect(key.toString("hex")).toBe(vectors.contentKeyHex);
    const onPhone = receiver(sessionId, "events", (e, kid) => (e === epoch && kid === H ? key : undefined), () => epoch);
    expect(onPhone(SealedFrameSchema.parse(vectors.eventFrame))).toEqual(vectors.inner);

    const phonePub = acceptAgreement(new Map([[P, phoneDevice]]), sessionId, SealedKeyFrameSchema.parse(vectors.phoneKeyFrame));
    const ck = commandKey(host.privateKey, phonePub, sessionId, epoch, P, H);
    const onHost = receiver(sessionId, "commands", (e, kid) => (e === epoch && kid === P ? ck : undefined), () => epoch);
    expect(onHost(SealedFrameSchema.parse(vectors.commandFrame))).toEqual(vectors.command);
  });

  it("a binding for another session, epoch, key or device does not verify", () => {
    const s = vectors.hostKeyFrame.sender;
    expect(verifyBinding(hostDevice, s.keyId, s.agreementPub, sessionId, epoch, s.binding)).toBe(true);
    expect(verifyBinding(hostDevice, s.keyId, s.agreementPub, "sess_other", epoch, s.binding)).toBe(false);
    expect(verifyBinding(hostDevice, s.keyId, s.agreementPub, sessionId, 2, s.binding)).toBe(false);
    expect(verifyBinding(hostDevice, s.keyId, phone.pub, sessionId, epoch, s.binding)).toBe(false);
    expect(verifyBinding(phoneDevice, s.keyId, s.agreementPub, sessionId, epoch, s.binding)).toBe(false);
  });
});

describe("increment 2 vectors: host identity as served, sealed key ids", () => {
  it("the served host identity is the vector host key and verifies the host binding", () => {
    const key = identityKeyFromHex(vectors.hostIdentityHex);
    expect(key.export({ format: "jwk" })).toEqual(vectors.hostDevicePublicJwk);
    const s = vectors.hostKeyFrame.sender;
    expect(verifyBinding(key, s.keyId, s.agreementPub, vectors.sessionId, vectors.epoch, s.binding)).toBe(true);
    expect(() => identityKeyFromHex("02" + vectors.hostIdentityHex.slice(2, 66))).toThrow();
  });

  it("sealed key ids round-trip and malformed ones are refused", () => {
    const host = parseSealedKid(vectors.sealedKidExamples.host)!;
    expect(host).toEqual({ kind: "executor", credentialId: "0b1c2d3e-4f50-4612-8a3b-4c5d6e7f8091", keyId: "hk1" });
    expect(sealedKid(host)).toBe(vectors.sealedKidExamples.host);
    const phone = parseSealedKid(vectors.sealedKidExamples.phone)!;
    expect(phone).toEqual({ kind: "phone", credentialId: "1c2d3e4f-5061-4723-8b4c-5d6e7f8091a2", keyId: "2d3e4f50-6172-4834-9c5d-6e7f8091a2b3" });
    expect(sealedKid(phone)).toBe(vectors.sealedKidExamples.phone);
    // The paired key (`device.`) is among the invalid ones since increment 4.
    for (const bad of vectors.sealedKidExamples.invalid) expect(parseSealedKid(bad), bad).toBeNull();
    expect(parseSealedKid(`executor.${host.credentialId}.` + "k".repeat(200))).toBeNull();
  });
});
