import { expect, it } from "vitest";
import { beginSchema, decisionSchema, fingerprint, possessionInput } from "../delegation-contract";
import v from "./delegation-v1.json";

it("pins possession bytes and rejects client-supplied approval evidence", () => {
  const phone = beginSchema.parse(v.begin.request);
  expect(fingerprint(phone.publicKey)).toBe(v.review.response.fingerprint);
  expect(possessionInput(v.begin.response.intentId, v.review.request.challengeHash, phone)).toBe(v.input);
  expect(decisionSchema.safeParse(v.negative[0].request).success).toBe(false);
});
