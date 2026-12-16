import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { devicePairing } from "../index";

const scope = { tenantId: "tenant-A", userId: "user-A", sessionId: "sess_A" };
const now = 1_800_000_000_000;
const lifetime = 120_000;
const qr = "BRAAVO-PAIR|1|" + "01".repeat(32);
const challengeHash = createHash("sha256").update(qr).digest("hex");
const record = {
  ...scope, version: 1, challengeHash, issuedAtMs: now, expiresAtMs: now + lifetime, consumedAtMs: null,
};

afterEach(() => vi.unstubAllGlobals());

describe("YENI-33 pairing challenge v1", () => {
  it("uses fresh 32-byte Web Crypto draws and keeps all account and time data off the QR", async () => {
    let draw = 0;
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(++draw));
    vi.stubGlobal("crypto", { getRandomValues, subtle: globalThis.crypto.subtle });
    const first = await devicePairing.issuePairingChallenge(scope, now);
    const second = await devicePairing.issuePairingChallenge(scope, now);
    expect(getRandomValues).toHaveBeenCalledTimes(2);
    expect(first).toEqual({ qrText: qr, record });
    expect(second?.qrText).toBe("BRAAVO-PAIR|1|" + "02".repeat(32));
    expect(second?.record.challengeHash).not.toBe(challengeHash);
    expect(await devicePairing.parsePairingQr(qr)).toEqual({ version: 1, challengeHash });
    expect(await devicePairing.isPairingEligible(second?.qrText, record, scope, now)).toBe(false);
  });

  it("rejects non-canonical text without trimming, URL handling, JSON parsing or echo", async () => {
    for (const bad of [
      null, 42, { qrText: qr }, JSON.stringify({ qr }), new String(qr),
      " " + qr, qr + "\r\n", qr + "\0", qr.slice(0, -1), qr + "a",
      qr.replace("|1|", "|2|"), qr.replace("|1|", "|01|"), qr.replace("01", "AB"),
      qr.replace("01", "０１"), qr.replace("01", "0\u200b1"), qr.toLowerCase(),
      "https://example.test/" + qr, "braavo://pair?challenge=" + qr,
      qr + "|user-A", qr + "?next=/redirect", qr + "#token=sample", qr + "x".repeat(100_000),
    ]) {
      expect(await devicePairing.parsePairingQr(bad)).toBeNull();
      expect(await devicePairing.isPairingEligible(bad, record, scope, now)).toBe(false);
    }
  });

  it("matches the trusted tenant, user and originating session independently", async () => {
    for (const key of ["tenantId", "userId", "sessionId"]) {
      for (const value of ["other", undefined, "", " ", "a\nb", 1]) {
        expect(await devicePairing.isPairingEligible(qr, record, { ...scope, [key]: value }, now)).toBe(false);
        expect(await devicePairing.isPairingEligible(qr, { ...record, [key]: value }, scope, now)).toBe(false);
      }
      expect(await devicePairing.issuePairingChallenge({ ...scope, [key]: "" }, now)).toBeNull();
    }
    expect(await devicePairing.isPairingEligible(qr, null, scope, now)).toBe(false);
    expect(await devicePairing.isPairingEligible(qr, record, null, now)).toBe(false);
    expect(await devicePairing.isPairingEligible(qr, { ...record, version: 2 }, scope, now)).toBe(false);
    expect(await devicePairing.isPairingEligible(qr, { ...record, redirect: "elsewhere" }, scope, now)).toBe(false);
    expect(await devicePairing.isPairingEligible(qr, record, { ...scope, extra: true }, now)).toBe(false);
  });

  it("uses a trusted millisecond clock, an inclusive start and an exclusive expiry", async () => {
    expect(await devicePairing.isPairingEligible(qr, record, scope, now)).toBe(true);
    expect(await devicePairing.isPairingEligible(qr, record, scope, now + lifetime - 1)).toBe(true);
    for (const time of [now - 1, now + lifetime, now + lifetime + 1, NaN, Infinity, now + 0.5]) {
      expect(await devicePairing.isPairingEligible(qr, record, scope, time)).toBe(false);
    }
    for (const expiresAtMs of [now - 1, now, now + lifetime + 1, Infinity, "later"]) {
      expect(await devicePairing.isPairingEligible(qr, { ...record, expiresAtMs }, scope, now)).toBe(false);
    }
    for (const time of [0, -1, NaN, now + 0.5, Number.MAX_SAFE_INTEGER]) {
      expect(await devicePairing.issuePairingChallenge(scope, time)).toBeNull();
    }
  });

  it("is only a preflight and rejects any state except explicit, unused null", async () => {
    const frozen = Object.freeze({ ...record });
    expect(await devicePairing.isPairingEligible(qr, frozen, scope, now)).toBe(true);
    expect(await devicePairing.isPairingEligible(qr, frozen, scope, now)).toBe(true);
    const { consumedAtMs: _, ...missing } = record;
    expect(await devicePairing.isPairingEligible(qr, missing, scope, now)).toBe(false);
    const inherited = Object.assign(Object.create({ consumedAtMs: null }), missing);
    expect(await devicePairing.isPairingEligible(qr, inherited, scope, now)).toBe(false);
    for (const consumedAtMs of [now, 0, undefined, false, "null", {}]) {
      expect(await devicePairing.isPairingEligible(qr, { ...record, consumedAtMs }, scope, now)).toBe(false);
    }
  });

  it("fails closed without a secure source or digest and never falls back to Math.random", async () => {
    vi.stubGlobal("crypto", undefined);
    expect(await devicePairing.issuePairingChallenge(scope, now)).toBeNull();
    expect(await devicePairing.parsePairingQr(qr)).toBeNull();
    expect(await devicePairing.isPairingEligible(qr, record, scope, now)).toBe(false);
    vi.stubGlobal("crypto", { getRandomValues() { throw Error("synthetic failure"); } });
    expect(await devicePairing.issuePairingChallenge(scope, now)).toBeNull();
  });
});
