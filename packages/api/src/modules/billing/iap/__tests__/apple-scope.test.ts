import { describe, it, expect } from "vitest";
import {
  AppleNotificationScopeError,
  ALL_APPLE_ENVIRONMENTS,
  assertAppleNotificationScope,
  parseAcceptedEnvironments,
} from "../apple-scope";

// BRA-300 (A3): a notification is signed by Apple, but Apple signs notifications of EVERY app and of the
// Sandbox too. Signature proof says "from Apple", not "for us". The bundle id and the environment of the
// signed payload (outer `data` and inner signed transaction) must match configuration.
const BUNDLE = "com.example.app";
const ALL = parseAcceptedEnvironments(undefined);
const cfg = { bundleId: BUNDLE, acceptedEnvironments: ALL };
const ok = { dataBundleId: BUNDLE, dataEnvironment: "Production", txBundleId: BUNDLE, txEnvironment: "Production" };

function codeOf(fn: () => void): { code: string; retryable: boolean; message: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof AppleNotificationScopeError) return { code: e.code, retryable: e.retryable, message: e.message };
    throw e;
  }
  throw new Error("expected AppleNotificationScopeError, nothing thrown");
}

describe("assertAppleNotificationScope (BRA-300)", () => {
  it("passes when bundle id and environment match on the outer data and the inner transaction", () => {
    expect(() => assertAppleNotificationScope(ok, cfg)).not.toThrow();
  });

  it("rejects another app's bundle id (outer data or inner transaction) as poison, not retryable", () => {
    const outer = codeOf(() => assertAppleNotificationScope({ ...ok, dataBundleId: "com.other.app" }, cfg));
    expect(outer).toMatchObject({ code: "APPLE_BUNDLE_MISMATCH", retryable: false });
    const inner = codeOf(() => assertAppleNotificationScope({ ...ok, txBundleId: "com.other.app" }, cfg));
    expect(inner).toMatchObject({ code: "APPLE_BUNDLE_MISMATCH", retryable: false });
  });

  it("rejects a missing or non-string bundle id on either side (absence is not a pass)", () => {
    for (const bad of [undefined, null, 5, "", {}]) {
      expect(codeOf(() => assertAppleNotificationScope({ ...ok, dataBundleId: bad }, cfg)).code).toBe("APPLE_BUNDLE_MISMATCH");
      expect(codeOf(() => assertAppleNotificationScope({ ...ok, txBundleId: bad }, cfg)).code).toBe("APPLE_BUNDLE_MISMATCH");
    }
  });

  it("bundle id comparison is exact (no case folding, no prefix, no trailing text)", () => {
    for (const bad of ["COM.EXAMPLE.APP", "com.example.app.beta", "com.example", " com.example.app"]) {
      expect(codeOf(() => assertAppleNotificationScope({ ...ok, txBundleId: bad }, cfg)).code).toBe("APPLE_BUNDLE_MISMATCH");
    }
  });

  it("an unconfigured bundle id is a RETRYABLE condition (our config problem), never a silent drop of genuine events", () => {
    for (const unset of [undefined, ""]) {
      expect(codeOf(() => assertAppleNotificationScope(ok, { bundleId: unset, acceptedEnvironments: ALL })))
        .toMatchObject({ code: "APPLE_BUNDLE_NOT_CONFIGURED", retryable: true });
    }
  });

  it("by default every Apple environment is accepted (a Sandbox event keeps being accepted and only marked, as before)", () => {
    for (const env of ALL_APPLE_ENVIRONMENTS) {
      expect(() => assertAppleNotificationScope({ ...ok, dataEnvironment: env, txEnvironment: env }, cfg)).not.toThrow();
    }
    expect([...ALL_APPLE_ENVIRONMENTS].sort()).toEqual(["LocalTesting", "Production", "Sandbox", "Xcode"]);
  });

  it("with Production only configured, Sandbox/Xcode/LocalTesting events are refused as poison", () => {
    const strict = { bundleId: BUNDLE, acceptedEnvironments: parseAcceptedEnvironments("Production") };
    expect(() => assertAppleNotificationScope(ok, strict)).not.toThrow();
    for (const env of ["Sandbox", "Xcode", "LocalTesting"]) {
      expect(codeOf(() => assertAppleNotificationScope({ ...ok, dataEnvironment: env, txEnvironment: env }, strict)))
        .toMatchObject({ code: "APPLE_ENVIRONMENT_NOT_ACCEPTED", retryable: false });
    }
  });

  it("refuses an unknown environment string, a missing one, and an outer/inner disagreement", () => {
    for (const bad of ["Staging", "production", "", undefined, null, 1]) {
      expect(codeOf(() => assertAppleNotificationScope({ ...ok, txEnvironment: bad }, cfg)).code).toBe("APPLE_ENVIRONMENT_NOT_ACCEPTED");
    }
    // outer says Production, inner says Sandbox: the two signed parts disagree
    expect(codeOf(() => assertAppleNotificationScope({ ...ok, dataEnvironment: "Production", txEnvironment: "Sandbox" }, cfg)).code)
      .toBe("APPLE_ENVIRONMENT_NOT_ACCEPTED");
    // outer environment absent is tolerated only if the inner one is acceptable and consistent policy says so: absent outer = refuse
    expect(codeOf(() => assertAppleNotificationScope({ ...ok, dataEnvironment: undefined }, cfg)).code).toBe("APPLE_ENVIRONMENT_NOT_ACCEPTED");
  });

  it("the error carries a fixed code only: it never echoes the offending value (public logs)", () => {
    const e = codeOf(() => assertAppleNotificationScope({ ...ok, txBundleId: "com.attacker.secretvalue" }, cfg));
    expect(e.message).not.toContain("attacker");
    expect(e.message).not.toContain("secretvalue");
    expect(e.message).toContain("APPLE_BUNDLE_MISMATCH");
    const f = codeOf(() => assertAppleNotificationScope({ ...ok, txEnvironment: "StagingValueX" }, cfg));
    expect(f.message).not.toContain("StagingValueX");
  });
});

describe("parseAcceptedEnvironments (configuration)", () => {
  it("unset or blank means all four Apple environments", () => {
    for (const raw of [undefined, "", "   "]) expect([...parseAcceptedEnvironments(raw)].sort()).toEqual([...ALL_APPLE_ENVIRONMENTS].sort());
  });

  it("reads a comma separated list, trimmed, exact names only", () => {
    expect([...parseAcceptedEnvironments("Production")]).toEqual(["Production"]);
    expect([...parseAcceptedEnvironments(" Production , Sandbox ")].sort()).toEqual(["Production", "Sandbox"]);
  });

  it("an unknown name or an empty list entry fails loudly at parse time (a typo must not silently accept or refuse everything)", () => {
    for (const bad of ["Prod", "production", "Production,", "Production,,Sandbox", "Production Sandbox"]) {
      expect(() => parseAcceptedEnvironments(bad)).toThrow(/APPLE_ASN_ACCEPTED_ENVIRONMENTS/);
    }
  });
});
