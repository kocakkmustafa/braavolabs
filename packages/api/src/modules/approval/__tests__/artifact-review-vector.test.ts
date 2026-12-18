import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySignature } from "../../../../../braavo-core/src/signed-approval";
import fixture from "./artifact-review-v1.json";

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
