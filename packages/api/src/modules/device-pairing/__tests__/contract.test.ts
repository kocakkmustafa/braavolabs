import { expect, it } from "vitest";
import { enrollSchema, enrollmentInput, pairingLink, qrFromLink } from "../contract";
import v from "./v1.json";

it("pins v1 signing bytes and requires explicit confirmation", () => {
  expect(enrollmentInput(v.scope, v.challengeHash, enrollSchema.parse(v.enroll.request))).toBe(v.input);
  expect(enrollSchema.safeParse(v.negative[0].request).success).toBe(false);
  expect(enrollSchema.safeParse({ ...v.enroll.request, ...v.scope }).success).toBe(false);
});

it("transports only the same challenge via a strict fragment", () => {
  const { link, qrText } = v.issue.response;
  expect(pairingLink(qrText)).toBe(link);
  expect(qrFromLink(link)).toBe(qrText);
  for (const bad of [null, link + "&next=x", link.replace("#", "?"), link.toUpperCase(),
    link.replace("v1", "v2"), link.replace("pair", "evil"), link.slice(0, -1)]) {
    expect(qrFromLink(bad)).toBeNull();
  }
});
