import { expect, it } from "vitest";
import { enrollSchema, enrollmentInput } from "../contract";
import v from "./v1.json";

it("pins v1 signing bytes and requires explicit confirmation", () => {
  expect(enrollmentInput(v.scope, v.challengeHash, enrollSchema.parse(v.enroll.request))).toBe(v.input);
  expect(enrollSchema.safeParse(v.negative[0].request).success).toBe(false);
  expect(enrollSchema.safeParse({ ...v.enroll.request, ...v.scope }).success).toBe(false);
});
