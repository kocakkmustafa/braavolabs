import { describe, expect, it } from "vitest";
import {
  STORE_ENVIRONMENTS,
  appleStoreEnvironment,
  googleStoreEnvironment,
  mergeStoreEnvironment,
} from "../store-environment";

// BRA-253: which store environment a purchase came from. Fixed dictionary
// production | sandbox | test | other; absent information stays undefined (the
// database stores NULL = "environment unknown"), it is never guessed.
describe("store environment dictionary", () => {
  it("is exactly production | sandbox | test | other", () => {
    expect([...STORE_ENVIRONMENTS]).toEqual(["production", "sandbox", "test", "other"]);
  });
});

describe("Apple: transaction payload environment, else the base that answered", () => {
  it.each([
    ["Production", undefined, "production"],
    ["Sandbox", undefined, "sandbox"],
    // Orchestration/Yönetim decision: Xcode and LocalTesting are not real payments, same as Sandbox
    ["Xcode", undefined, "sandbox"],
    ["LocalTesting", undefined, "sandbox"],
    // the payload wins over the base even when they disagree
    ["Production", "sandbox", "production"],
    ["Sandbox", "production", "sandbox"],
  ] as const)("payload %s, base %s -> %s", (raw, base, expected) => {
    expect(appleStoreEnvironment(raw, base)).toBe(expected);
  });

  it.each([
    [undefined, "production", "production"],
    [undefined, "sandbox", "sandbox"],
    [null, "sandbox", "sandbox"],
    ["", "sandbox", "sandbox"],
    [42, "production", "production"],
  ] as const)("no usable payload value (%j) falls back to the answering base %s", (raw, base, expected) => {
    expect(appleStoreEnvironment(raw, base)).toBe(expected);
  });

  it("an unknown payload value is 'other', never echoed and never guessed from the base", () => {
    for (const raw of ["Foo", "production", "SANDBOX", "Sandbox ", "prod"]) {
      expect(appleStoreEnvironment(raw, "production")).toBe("other");
      expect(appleStoreEnvironment(raw, undefined)).toBe("other");
    }
  });

  it("nothing known at all stays undefined (stored as NULL)", () => {
    expect(appleStoreEnvironment(undefined, undefined)).toBeUndefined();
    expect(appleStoreEnvironment(null, undefined)).toBeUndefined();
    expect(appleStoreEnvironment("", undefined)).toBeUndefined();
    expect(appleStoreEnvironment({}, undefined)).toBeUndefined();
  });
});

describe("Google: subscriptionsv2 testPurchase", () => {
  it("a present testPurchase object (even empty) is a test purchase", () => {
    expect(googleStoreEnvironment({ testPurchase: {} })).toBe("test");
  });
  it("an absent or null testPurchase is production (documented: only present for test purchases)", () => {
    expect(googleStoreEnvironment({})).toBe("production");
    expect(googleStoreEnvironment({ testPurchase: null })).toBe("production");
    expect(googleStoreEnvironment({ testPurchase: undefined })).toBe("production");
  });
  it("a non-object testPurchase is not trusted: 'other'", () => {
    for (const v of ["yes", 1, true, []]) expect(googleStoreEnvironment({ testPurchase: v })).toBe("other");
  });
});

describe("merge: a stored value is never overwritten by a different one", () => {
  it("NULL takes the new value", () => {
    expect(mergeStoreEnvironment(null, "sandbox")).toEqual({ value: "sandbox", conflict: false });
    expect(mergeStoreEnvironment(undefined, "production")).toEqual({ value: "production", conflict: false });
  });
  it("the same value stays", () => {
    expect(mergeStoreEnvironment("production", "production")).toEqual({ value: "production", conflict: false });
  });
  it("a different value keeps the stored one and reports a conflict", () => {
    expect(mergeStoreEnvironment("production", "sandbox")).toEqual({ value: "production", conflict: true });
    expect(mergeStoreEnvironment("sandbox", "production")).toEqual({ value: "sandbox", conflict: true });
  });
  it("an unknown new value changes nothing", () => {
    expect(mergeStoreEnvironment("test", undefined)).toEqual({ value: "test", conflict: false });
    expect(mergeStoreEnvironment(null, undefined)).toEqual({ value: null, conflict: false });
  });
});
