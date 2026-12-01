/**
 * BRA-118: TOTP / recovery-code primitives, checked against the published
 * RFC 4226 (HOTP) and RFC 6238 (TOTP, SHA-1) test vectors.
 */
import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  hotp,
  normalizeRecoveryCode,
  otpauthUri,
  totpAt,
  verifyTotp,
} from "../totp";

// RFC 4226 / 6238 shared secret: ASCII "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

describe("base32", () => {
  it("encodes the RFC 4648 vectors", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Encode(Buffer.from("fooba"))).toBe("MZXW6YTB");
    expect(base32Encode(Buffer.from("f"))).toBe("MY");
  });
  it("round-trips random bytes and tolerates case, spaces, dashes and padding", () => {
    const bytes = Buffer.from(Array.from({ length: 20 }, (_, i) => (i * 37 + 11) & 255));
    const encoded = base32Encode(bytes);
    expect(base32Decode(encoded).equals(bytes)).toBe(true);
    expect(base32Decode(encoded.toLowerCase().replace(/(.{4})/g, "$1 ") + "====").equals(bytes)).toBe(true);
  });
  it("rejects characters outside the alphabet", () => {
    expect(() => base32Decode("AB1C")).toThrow();
    expect(() => base32Decode("AB$C")).toThrow();
  });
});

describe("HOTP (RFC 4226 appendix D)", () => {
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  expected.forEach((code, counter) => {
    it(`counter ${counter} -> ${code}`, () => {
      expect(hotp(RFC_SECRET, counter)).toBe(code);
    });
  });
});

describe("TOTP (RFC 6238 appendix B, SHA-1, last six digits)", () => {
  const vectors: Array<[number, string]> = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ];
  for (const [seconds, code] of vectors) {
    it(`T=${seconds}s -> ${code}`, () => {
      expect(totpAt(RFC_SECRET, seconds * 1000)).toBe(code);
    });
  }
});

describe("verifyTotp", () => {
  const now = 1_700_000_000_000;
  const secret = generateTotpSecret();
  const step = Math.floor(now / 30000);

  it("accepts the current code and returns its step", () => {
    expect(verifyTotp(secret, totpAt(secret, now), now)).toBe(step);
  });
  it("accepts one step of clock skew each way and refuses two", () => {
    expect(verifyTotp(secret, totpAt(secret, now - 30000), now)).toBe(step - 1);
    expect(verifyTotp(secret, totpAt(secret, now + 30000), now)).toBe(step + 1);
    expect(verifyTotp(secret, totpAt(secret, now - 60000), now)).toBeNull();
    expect(verifyTotp(secret, totpAt(secret, now + 60000), now)).toBeNull();
  });
  it("refuses a wrong code, wrong length, non-digits and other secrets", () => {
    const good = totpAt(secret, now);
    const wrong = String((Number(good) + 1) % 1_000_000).padStart(6, "0");
    expect(verifyTotp(secret, wrong, now)).toBeNull();
    expect(verifyTotp(secret, good.slice(0, 5), now)).toBeNull();
    expect(verifyTotp(secret, good + "0", now)).toBeNull();
    expect(verifyTotp(secret, "12345a", now)).toBeNull();
    expect(verifyTotp(secret, "", now)).toBeNull();
    expect(verifyTotp(generateTotpSecret(), good, now)).toBeNull();
  });
  it("tolerates spaces typed into the code (123 456)", () => {
    const good = totpAt(secret, now);
    expect(verifyTotp(secret, `${good.slice(0, 3)} ${good.slice(3)}`, now)).toBe(step);
  });
  it("replay protection: a step at or below the last accepted step is refused", () => {
    const code = totpAt(secret, now);
    expect(verifyTotp(secret, code, now, step)).toBeNull(); // same code again
    expect(verifyTotp(secret, totpAt(secret, now - 30000), now, step)).toBeNull(); // older in-window code
    expect(verifyTotp(secret, totpAt(secret, now + 30000), now, step)).toBe(step + 1); // a newer one still works
  });
});

describe("otpauthUri", () => {
  it("is a totp URI with encoded label and the fixed parameters", () => {
    const uri = otpauthUri("JBSWY3DPEHPK3PXP", "a+b@example.com");
    expect(uri.startsWith("otpauth://totp/Braavolabs:a%2Bb%40example.com?")).toBe(true);
    const params = new URL(uri).searchParams;
    expect(params.get("secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(params.get("issuer")).toBe("Braavolabs");
    expect(params.get("algorithm")).toBe("SHA1");
    expect(params.get("digits")).toBe("6");
    expect(params.get("period")).toBe("30");
  });
});

describe("secrets and recovery codes", () => {
  it("a generated secret is 160-bit base32 and differs every time", () => {
    const a = generateTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(a)).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(a);
  });
  it("recovery codes are XXXXX-XXXXX from the unambiguous alphabet", () => {
    for (let i = 0; i < 200; i++) expect(generateRecoveryCode()).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  });
  it("a batch has the requested size and no duplicates", () => {
    const codes = generateRecoveryCodes(10);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
  });
  it("normalisation is case/dash/space-insensitive and rejects wrong shapes", () => {
    expect(normalizeRecoveryCode("abcde-fghjk")).toBe("ABCDEFGHJK");
    expect(normalizeRecoveryCode(" ABCDE FGHJK ")).toBe("ABCDEFGHJK");
    expect(normalizeRecoveryCode("ABCDE-FGHJ")).toBeNull();
    expect(normalizeRecoveryCode("ABCDE-FGHJ0")).toBeNull(); // 0 is not in the alphabet
    expect(normalizeRecoveryCode("")).toBeNull();
  });
  it("hashing is keyed, deterministic and does not leak the code", () => {
    const a = hashRecoveryCode("ABCDEFGHJK", "key-one");
    expect(a).toBe(hashRecoveryCode("ABCDEFGHJK", "key-one"));
    expect(a).not.toBe(hashRecoveryCode("ABCDEFGHJK", "key-two"));
    expect(a).not.toBe(hashRecoveryCode("ABCDEFGHJL", "key-one"));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain("ABCDE");
  });
});
