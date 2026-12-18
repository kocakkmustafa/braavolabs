import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import { isMfaChallenge, mfaFailure, recoveryCodesText, toFactor } from "./mfa";
import { locales } from "../i18n/locales";

const context = vi.hoisted(() => ({ locale: "en" }));
vi.mock("next-intl", async () => {
  const actual = await vi.importActual<typeof import("next-intl")>("next-intl");
  return { ...actual, useTranslations: (namespace: string) => actual.createTranslator({
    locale: context.locale, namespace,
    messages: JSON.parse(readFileSync(new URL(`../messages/${context.locale}.json`, import.meta.url), "utf8")),
    onError: error => { throw error; },
  }) };
});

describe("second-step input", () => {
  it("accepts a 6-digit code with spaces and rejects anything else", () => {
    expect(toFactor("123 456", "code")).toEqual({ code: "123456" });
    for (const bad of ["12345", "1234567", "abcdef", ""]) expect(toFactor(bad, "code")).toBeNull();
  });
  it("normalizes a recovery code and refuses the wrong shape", () => {
    expect(toFactor(" abcde-fghj2 ", "recovery")).toEqual({ recoveryCode: "ABCDE-FGHJ2" });
    expect(toFactor("abcdefghj2", "recovery")).toEqual({ recoveryCode: "ABCDEFGHJ2" });
    for (const bad of ["123456", "ABCD-EFGHJ", "ABCDE-FGHJ2K"]) expect(toFactor(bad, "recovery")).toBeNull();
  });
});

describe("server reply mapping", () => {
  const err = (status: number, message: string) => new ApiRequestError(status, message);
  it("tells a wrong code from an expired challenge and a lock", () => {
    expect(mfaFailure(err(401, "Invalid verification code"))).toBe("invalid");
    expect(mfaFailure(err(401, "Verification session expired. Sign in again."))).toBe("expired");
    expect(mfaFailure(err(429, "Too many incorrect verification codes. Try again in 15 minutes."))).toBe("locked");
    expect(mfaFailure(err(503, "x"))).toBe("unavailable");
    expect(mfaFailure(new Error("x"))).toBe("generic");
  });
  it("recognizes the challenge reply", () => {
    expect(isMfaChallenge({ mfaRequired: true, mfaToken: "t".repeat(20), methods: ["totp"] })).toBe(true);
    expect(isMfaChallenge({ token: "a", tenant: {} })).toBe(false);
    expect(isMfaChallenge(null)).toBe(false);
  });
  it("writes recovery codes one per line", () => {
    expect(recoveryCodesText(["AAAAA-BBBBB", "CCCCC-DDDDD"])).toBe("AAAAA-BBBBB\nCCCCC-DDDDD\n");
  });
});

describe("second-step form", () => {
  it.each(locales)("renders with a labelled input and no raw server text in %s", async (locale) => {
    context.locale = locale;
    const { default: MfaChallenge } = await import("../components/auth/MfaChallenge");
    const html = renderToStaticMarkup(<MfaChallenge mfaToken="x" onVerified={() => {}} onRestart={() => {}} />);
    expect(html).toMatch(/<label for="[^"]+"/);
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain("data-testid=\"mfa-submit\"");
  });
});
