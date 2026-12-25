import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { matchTotp, newRecoveryCodes, newTotpKey, otpauthLink, recoveryDigest, totpCode, totpStep } from "./totp";

/** The digits 1 to 9 and 0, twice: from the published test table in RFC 6238, appendix B. */
const RFC = "GEZDGNBV".concat("GY3TQOJQ").repeat(2);

describe("codes of an authenticator app", () => {
  it.each([[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]])(
    "matches RFC 6238 at %i seconds", (seconds, code) => {
      expect(totpCode(RFC, totpStep(seconds * 1000))).toBe(code);
    });

  it("accepts one step of drift each way and nothing further", () => {
    const base32 = newTotpKey();
    expect(base32).toMatch(/^[A-Z2-7]{32}$/);
    const now = 1_800_000_000_000;
    const at = totpStep(now);
    for (const d of [-1, 0, 1]) expect(matchTotp(base32, totpCode(base32, at + d), null, now)).toBe(at + d);
    for (const d of [-3, -2, 2, 3]) expect(matchTotp(base32, totpCode(base32, at + d), null, now)).toBeNull();
  });

  it("refuses a code that was used, and an older one after a newer one", () => {
    const base32 = newTotpKey();
    const now = 1_800_000_000_000;
    const at = totpStep(now);
    expect(matchTotp(base32, totpCode(base32, at), at, now)).toBeNull();
    expect(matchTotp(base32, totpCode(base32, at - 1), at, now)).toBeNull();
    expect(matchTotp(base32, totpCode(base32, at + 1), at, now)).toBe(at + 1);
  });

  it.each(["", "12345", "1234567", "12 456", "abcdef", "１２３４５６", "-12345"])("refuses %j without a look at the key", (code) => {
    expect(matchTotp(newTotpKey(), code, null)).toBeNull();
  });

  it("writes the account into the link so that it cannot add a parameter", () => {
    const link = new URL(otpauthLink(RFC, "a&digits=1?b#c@example.invalid"));
    expect(link.searchParams.get("digits")).toBe("6");
    expect(decodeURIComponent(link.pathname)).toContain("a&digits=1?b#c@example.invalid");
  });
});

describe("recovery codes", () => {
  it("are ten different ones, read in any case and spacing, and belong to one account", () => {
    const codes = newRecoveryCodes();
    const user = randomUUID();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
    const digest = recoveryDigest(user, codes[0]!);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(recoveryDigest(user, ` ${codes[0]!.toLowerCase().replaceAll("-", " ")} `)).toBe(digest);
    expect(recoveryDigest(randomUUID(), codes[0]!)).not.toBe(digest);
    expect(recoveryDigest(user, codes[1]!)).not.toBe(digest);
    for (const wrong of ["", "123456", codes[0]!.slice(1), `${codes[0]}A`, "0".repeat(16)]) expect(recoveryDigest(user, wrong)).toBeNull();
  });
});
