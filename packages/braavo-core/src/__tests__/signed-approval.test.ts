import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signedApproval } from "../index";

const decision = {
  tenantId: "tenant_1",
  userId: "user_2",
  deviceId: "phone_3",
  keyId: "key_4",
  sessionId: "sess_5",
  runId: "run_6",
  approvalId: "approval_7",
  actionId: "action_8",
  actionHash: "v1:" + "ab".repeat(32),
  nonce: "0123456789abcdef0123456789_-ABCD",
  expiresAtMs: 1_800_000_000_000,
  decision: "APPROVED",
} as const;
const now = decision.expiresAtMs - 1;

// A literal signing vector, independent of field iteration and envelope serialization.
const input = '["braavo.signed-approval",1,"ES256","tenant_1","user_2","phone_3","key_4","sess_5","run_6","approval_7","action_8","v1:abababababababababababababababababababababababababababababababab","0123456789abcdef0123456789_-ABCD",1800000000000,"APPROVED"]';
const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const publicKey = keys.publicKey.toCryptoKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
function signature(message: string, dsaEncoding: "ieee-p1363" | "der" = "ieee-p1363") {
  return sign("sha256", Buffer.from(message), { key: keys.privateKey, dsaEncoding }).toString("base64url");
}
const envelope = {
  protocol: "braavo.signed-approval", version: 1, algorithm: "ES256",
  payload: decision, signature: signature(input),
};

describe("signed exact-action decision v1", () => {
  it("pins the signing bytes, regardless of property order", async () => {
    expect(signedApproval.signingInput(Object.fromEntries(Object.entries(decision).reverse()))).toBe(input);
    const verified = await signedApproval.verifySignature(envelope, decision, publicKey, now);
    expect(verified).toEqual(decision);
    expect(verified).not.toBe(decision);
    expect(Object.isFrozen(verified)).toBe(true);
  });

  it("binds rejection independently and refuses a signature over the other decision", async () => {
    const payload = { ...decision, decision: "REJECTED" } as const;
    const changed = { ...envelope, payload };
    expect(await signedApproval.verifySignature(changed, payload, publicKey, now)).toBeNull();
    const signed = { ...changed, signature: signature(input.replace("APPROVED", "REJECTED")) };
    expect(await signedApproval.verifySignature(signed, payload, publicKey, now)).toEqual(payload);
  });

  it.each(Object.keys(decision))("requires the authoritative %s and includes it in the signed text", async name => {
    const field = name as keyof typeof decision;
    const value = decision[field];
    const replacement = field === "decision" ? "REJECTED" : typeof value === "number" ? value + 1 : value.slice(0, -1) + "0";
    const altered = { ...decision, [field]: replacement };
    expect(signedApproval.signingInput(altered)).not.toBeNull();
    expect(await signedApproval.verifySignature(envelope, altered, publicKey, now)).toBeNull();
    expect(await signedApproval.verifySignature({ ...envelope, payload: altered }, altered, publicKey, now)).toBeNull();
    const missing = { ...decision, [field]: undefined };
    expect(signedApproval.signingInput(missing)).toBeNull();
  });

  it("does not accept an attacker-selected key, malformed signatures or another curve", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
    const wrongKey = other.toCryptoKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const otherCurve = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey;
    const p384 = otherCurve.toCryptoKey({ name: "ECDSA", namedCurve: "P-384" }, false, ["verify"]);
    for (const key of [wrongKey, p384, null as never]) {
      expect(await signedApproval.verifySignature(envelope, decision, key, now)).toBeNull();
    }
    for (const invalid of [
      null, {}, { ...envelope, publicKey }, { ...envelope, version: 2 },
      { ...envelope, protocol: "other" }, { ...envelope, algorithm: "none" },
      { ...envelope, signature: signature(input, "der") }, { ...envelope, signature: envelope.signature + "==" },
      { ...envelope, signature: envelope.signature.slice(0, -1) + "B" },
      { ...envelope, signature: "A".repeat(86) }, { ...envelope, signature: "" },
      { ...envelope, payload: { ...decision, note: "unsigned" } },
    ]) {
      expect(await signedApproval.verifySignature(invalid, decision, publicKey, now)).toBeNull();
    }
  });

  it("rejects expiry at equality, invalid clocks and malformed or normalized fields", async () => {
    for (const clock of [decision.expiresAtMs, decision.expiresAtMs + 1, NaN, Infinity, -1, 1.1]) {
      expect(await signedApproval.verifySignature(envelope, decision, publicKey, clock)).toBeNull();
    }
    for (const invalid of [
      { actionHash: "v2:" + "ab".repeat(32) }, { actionHash: "a".repeat(64) },
      { actionHash: "v1:" + "AB".repeat(32) }, { nonce: "a".repeat(31) }, { nonce: "a".repeat(31) + "=" },
      { expiresAtMs: 1.5 }, { expiresAtMs: Number.MAX_SAFE_INTEGER }, { expiresAtMs: "1800000000000" },
      { userId: " user" }, { actionId: "x".repeat(201) }, { sessionId: "session\n" }, { deviceId: "\u200b" },
      { decision: "approve" }, { type: "approve" }, { input: "free text" },
    ]) {
      expect(signedApproval.signingInput({ ...decision, ...invalid })).toBeNull();
    }
  });
});

describe("signed rejection with words v2", () => {
  const rejection = { ...decision, decision: "REJECTED", wordsDigest: "cd".repeat(32) } as const;
  const wordsInput = input.replace(",1,", ",2,").replace('"APPROVED"]', '"REJECTED","' + "cd".repeat(32) + '"]');
  const signed = { ...envelope, version: 2, payload: rejection, signature: signature(wordsInput) };

  it("pins the signing bytes: version 2 and the digest as the last element", async () => {
    expect(signedApproval.wordsSigningInput(Object.fromEntries(Object.entries(rejection).reverse()))).toBe(wordsInput);
    const verified = await signedApproval.verifyWordsSignature(signed, rejection, publicKey, now);
    expect(verified).toEqual(rejection);
    expect(Object.isFrozen(verified)).toBe(true);
  });

  it.each(Object.keys(rejection))("requires the authoritative %s", async name => {
    const field = name as keyof typeof rejection;
    const value = rejection[field];
    const altered = { ...rejection, [field]: field === "decision" ? "APPROVED" : typeof value === "number" ? value + 1 : value.slice(0, -1) + "0" } as typeof rejection;
    expect(await signedApproval.verifyWordsSignature(signed, altered, publicKey, now)).toBeNull();
    expect(await signedApproval.verifyWordsSignature({ ...signed, payload: altered }, altered, publicKey, now)).toBeNull();
    expect(signedApproval.wordsSigningInput({ ...rejection, [field]: undefined })).toBeNull();
  });

  it("exists for a rejection only, and neither version passes as the other", async () => {
    expect(signedApproval.wordsSigningInput({ ...rejection, decision: "APPROVED" })).toBeNull();
    expect(signedApproval.wordsSigningInput({ ...rejection, wordsDigest: "CD".repeat(32) })).toBeNull();
    expect(signedApproval.wordsSigningInput({ ...rejection, words: "free text" })).toBeNull();
    expect(signedApproval.signingInput(rejection)).toBeNull();
    const { wordsDigest: _, ...plain } = rejection;
    const plainSigned = { ...envelope, payload: plain, signature: signature(input.replace("APPROVED", "REJECTED")) };
    expect(await signedApproval.verifySignature(plainSigned, plain, publicKey, now)).toEqual(plain);
    for (const value of [signed, { ...signed, version: 1 }, { ...signed, payload: plain }, { ...signed, version: 1, payload: plain }])
      expect(await signedApproval.verifySignature(value, plain, publicKey, now)).toBeNull();
    for (const value of [plainSigned, { ...plainSigned, version: 2 }, { ...signed, version: 1 }, { ...signed, signature: plainSigned.signature }, { ...signed, words: "x" }])
      expect(await signedApproval.verifyWordsSignature(value, rejection, publicKey, now)).toBeNull();
    expect(await signedApproval.verifyWordsSignature(signed, rejection, publicKey, rejection.expiresAtMs)).toBeNull();
  });
});
