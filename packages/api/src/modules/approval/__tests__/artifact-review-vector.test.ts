import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signingInput, verifySignature, verifyWordsSignature, wordsSigningInput } from "../../../../../braavo-core/src/signed-approval";
import { reviewWords } from "../../../lib/artifact-review";
import { receiptV1, receiptV2 } from "../../device-pairing/decision-receipt";
import fixture from "./artifact-review-v1.json";
import vectors from "./artifact-review-vectors.json";

describe("KOD-07 synthetic artifact-review.v1", () => {
  it("binds the exact UTF-8 review and #584 envelope", async () => {
    const { preview, decisionRequest, publicJwk, nowMs } = fixture;
    const { envelope } = decisionRequest.confirmation;
    const key = await crypto.subtle.importKey("jwk", publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const expected = { ...preview.signing, decision: "APPROVED" as const };
    expect(createHash("sha256").update(preview.text).digest("hex")).toBe(preview.digest);
    expect(expected.actionId).toBe(preview.revision);
    expect(await verifySignature(envelope, expected, key, nowMs)).toEqual(expected);
    expect(await verifySignature(envelope, expected, key, expected.expiresAtMs)).toBeNull();
    expect(await verifySignature(envelope, { ...expected, decision: "REJECTED" }, key, nowMs)).toBeNull();
  });
});

// artifact-review-vectors.json is the one file both clients copy unchanged: version 1 and version 2.
describe("KOD-07 artifact review vectors, version 1 and 2", () => {
  const { v1, v2, wordsCases } = vectors;
  const load = (jwk: JsonWebKey) => crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

  it("leaves version 1 as it was", () => { expect(v1).toEqual(fixture); });

  it("signs the digest of the words as the last element, and a rejection without words as version 1", async () => {
    const key = await load(v2.publicJwk);
    const { confirmation } = v2.decisionRequest;
    const expected = { ...v2.preview.signing, decision: "REJECTED" as const, wordsDigest: sha(v2.words) };
    expect(confirmation.words).toBe(v2.words);
    expect(wordsSigningInput(expected)).toBe(v2.input);
    expect(v2.input).toBe(v2.withoutWords.input.replace(",1,", ",2,").slice(0, -1) + "," + JSON.stringify(sha(v2.words)) + "]");
    expect(await verifyWordsSignature(confirmation.envelope, expected, key, v2.nowMs)).toEqual(expected);
    expect(await verifyWordsSignature(confirmation.envelope, { ...expected, wordsDigest: sha(v2.words + " ") }, key, v2.nowMs)).toBeNull();
    const plain = { ...v2.preview.signing, decision: "REJECTED" as const };
    expect(signingInput(plain)).toBe(v2.withoutWords.input);
    expect(await verifySignature(v2.withoutWords.confirmation.envelope, plain, key, v2.nowMs)).toEqual(plain);
  });

  it("answers with a receipt and an outcome that name the signed digest", () => {
    expect(receiptV2.parse(v2.receipt)).toEqual(v2.receipt);
    expect(receiptV1.safeParse(v2.receipt).success).toBe(false);
    expect(receiptV2.safeParse({ ...v2.receipt, version: 1 }).success).toBe(false);
    expect(receiptV2.safeParse({ ...v2.receipt, decision: "APPROVED" }).success).toBe(false);
    expect([v2.receipt.wordsDigest, v2.outcome.wordsDigest, v2.outcome.words]).toEqual([sha(v2.words), sha(v2.words), v2.words]);
    expect(v2.outcomeAgain).toEqual({ ...v2.outcome, words: null });
  });

  it.each(wordsCases)("words case %#: $ok", ({ words, ok }) => { expect(reviewWords.safeParse(words).success).toBe(ok); });
});
