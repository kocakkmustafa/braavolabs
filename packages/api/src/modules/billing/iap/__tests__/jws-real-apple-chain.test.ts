import { describe, it, expect, beforeAll } from "vitest";
import { X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompactSign, importPKCS8 } from "jose";
import {
  APPLE_INTERMEDIATE_MARKER_OID,
  APPLE_LEAF_MARKER_OID,
  APPLE_ROOT_CA_G3_PEM,
  certificateExtensionOids,
  verifyAppleJws,
} from "../jws";

/**
 * BRA-313: Apple's REAL, PUBLIC certificates in a test.
 *
 * The other jws tests build their chains with openssl, so they prove the verifier agrees with itself, not that
 * the marker OIDs and the CA rules match what Apple really ships. These two are the real certificates, as
 * published on https://www.apple.com/certificateauthority/ (public CA certificates, not secrets), fetched
 * 2026-12-05 and checked with openssl: the intermediate verifies against the root; SHA-256 fingerprints
 *   WWDR G6   BD:D4:ED:6E:74:69:1F:0C:2B:FD:01:BE:02:96:19:7A:F1:37:9E:04:18:E2:D3:00:EF:A9:C3:BE:F6:42:CA:30
 *   Root G3   63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79
 *
 * NOT covered here, and said so: the LEAF. A real leaf ("Prod ECC Mac App Store and iTunes Store Receipt
 * Signing", marker 1.2.840.113635.100.6.11.1) only exists inside a real Apple-signed payload, and none was
 * available. So the leaf marker is still unverified against real data; the first App Store Connect "Test
 * Notification" (or any real signed transaction) is that check.
 */
const REAL_WWDR_G6_DER_B64 =
  "MIIDFjCCApygAwIBAgIUIsGhRwp0c2nvU4YSycafPTjzbNcwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMjEwMzE3MjAzNzEwWhcNMzYwMzE5MDAwMDAwWjB1MUQwQgYDVQQDDDtBcHBsZSBXb3JsZHdpZGUgRGV2ZWxvcGVyIFJlbGF0aW9ucyBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTELMAkGA1UECwwCRzYxEzARBgNVBAoMCkFwcGxlIEluYy4xCzAJBgNVBAYTAlVTMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAEbsQKC94PrlWmZXnXgtxzdVJL8T0SGYngDRGpngn3N6PT8JMEb7FDi4bBmPhCnZ3/sq6PF/cGcKXWsL5vOteRhyJ45x3ASP7cOB+aao90fcpxSv/EZFbniAbNgZGhIhpIo4H6MIH3MBIGA1UdEwEB/wQIMAYBAf8CAQAwHwYDVR0jBBgwFoAUu7DeoVgziJqkipnevr3rr9rLJKswRgYIKwYBBQUHAQEEOjA4MDYGCCsGAQUFBzABhipodHRwOi8vb2NzcC5hcHBsZS5jb20vb2NzcDAzLWFwcGxlcm9vdGNhZzMwNwYDVR0fBDAwLjAsoCqgKIYmaHR0cDovL2NybC5hcHBsZS5jb20vYXBwbGVyb290Y2FnMy5jcmwwHQYDVR0OBBYEFD8vlCNR01DJmig97bB85c+lkGKZMA4GA1UdDwEB/wQEAwIBBjAQBgoqhkiG92NkBgIBBAIFADAKBggqhkjOPQQDAwNoADBlAjBAXhSq5IyKogMCPtw490BaB677CaEGJXufQB/EqZGd6CSjiCtOnuMTbXVXmxxcxfkCMQDTSPxarZXvNrkxU3TkUMI33yzvFVVRT4wxWJC994OsdcZ4+RGNsYDyR5gmdr0nDGg=";
const REAL_ROOT_G3_DER_B64 =
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA==";

const realIntermediate = () => new X509Certificate(Buffer.from(REAL_WWDR_G6_DER_B64, "base64"));
const realRoot = () => new X509Certificate(Buffer.from(REAL_ROOT_G3_DER_B64, "base64"));

describe("Apple's real public certificates (BRA-313)", () => {
  it("the real Root G3 is byte for byte the pinned root", () => {
    expect(realRoot().raw.equals(new X509Certificate(APPLE_ROOT_CA_G3_PEM).raw)).toBe(true);
  });

  it("the real WWDR G6 intermediate is what the verifier requires of an intermediate", () => {
    const int = realIntermediate();
    const root = realRoot();
    // purpose: a CA, carrying the intermediate marker and NOT the leaf marker
    expect(int.ca).toBe(true);
    const oids = certificateExtensionOids(int);
    expect(oids.has(APPLE_INTERMEDIATE_MARKER_OID)).toBe(true);
    expect(oids.has(APPLE_LEAF_MARKER_OID)).toBe(false);
    // link: issued by the root (names) and signed directly by it
    expect(int.issuer).toBe(root.subject);
    expect(int.verify(root.publicKey)).toBe(true);
    // the root is a CA, self-signed, and has no marker of either kind
    expect(root.ca).toBe(true);
    expect(root.verify(root.publicKey)).toBe(true);
    const rootOids = certificateExtensionOids(root);
    expect(rootOids.has(APPLE_INTERMEDIATE_MARKER_OID)).toBe(false);
    expect(rootOids.has(APPLE_LEAF_MARKER_OID)).toBe(false);
    // inside its validity window today
    const now = new Date();
    expect(now >= new Date(int.validFrom) && now <= new Date(int.validTo)).toBe(true);
  });

  // The leaf below is NOT Apple's (the real one is not available): a throw-away self-made one, with or without the
  // leaf marker. What matters is how far the verifier gets with the REAL intermediate and root and the DEFAULT
  // pinned root (no trustedRootsPem): the leaf marker rule, the real intermediate's purpose rules, the exactly-
  // three rule, the anchoring to the pinned root all run BEFORE the signature walk, so a leaf that is not signed
  // by the real intermediate ends at "chain is broken" and nowhere earlier.
  const d = (() => {
    try {
      execFileSync("openssl", ["version"], { stdio: "ignore" });
      return describe;
    } catch {
      return describe.skip;
    }
  })();

  d("with a throw-away leaf and the real intermediate and root", () => {
    let dir: string;
    const leaf: Record<string, { b64: string; pk8: string }> = {};
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "real-chain-"));
      const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
      for (const [tag, withMarker] of [["marked", true], ["plain", false]] as const) {
        ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${tag}.key`]);
        ssl([
          "req", "-x509", "-new", "-key", `${tag}.key`, "-sha256", "-days", "30", "-subj", "/CN=Throwaway Leaf",
          "-addext", "basicConstraints=critical,CA:FALSE",
          ...(withMarker ? ["-addext", `${APPLE_LEAF_MARKER_OID}=ASN1:NULL`] : []),
          "-out", `${tag}.pem`,
        ]);
        ssl(["pkcs8", "-topk8", "-nocrypt", "-in", `${tag}.key`, "-out", `${tag}.pk8`]);
        leaf[tag] = {
          b64: readFileSync(join(dir, `${tag}.pem`), "utf8").replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""),
          pk8: readFileSync(join(dir, `${tag}.pk8`), "utf8"),
        };
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const sign = async (l: { b64: string; pk8: string }, x5c: string[]) => {
      const key = await importPKCS8(l.pk8, "ES256");
      return new CompactSign(new TextEncoder().encode(JSON.stringify({ a: 1 })))
        .setProtectedHeader({ alg: "ES256", x5c })
        .sign(key);
    };

    it("a marked leaf passes every structural rule against the real intermediate and the pinned root, and stops only at the signature link", async () => {
      const jws = await sign(leaf.marked, [leaf.marked.b64, REAL_WWDR_G6_DER_B64, REAL_ROOT_G3_DER_B64]);
      await expect(verifyAppleJws(jws)).rejects.toThrow(/chain is broken/i);
    });

    it("a leaf without the leaf marker is refused for that, even under the real intermediate", async () => {
      const jws = await sign(leaf.plain, [leaf.plain.b64, REAL_WWDR_G6_DER_B64, REAL_ROOT_G3_DER_B64]);
      await expect(verifyAppleJws(jws)).rejects.toThrow(/leaf certificate lacks the App Store marker/i);
    });

    it("the real intermediate cannot be swapped for the real root in the middle (wrong purpose)", async () => {
      const jws = await sign(leaf.marked, [leaf.marked.b64, REAL_ROOT_G3_DER_B64, REAL_ROOT_G3_DER_B64]);
      await expect(verifyAppleJws(jws)).rejects.toThrow(/intermediate certificate lacks the App Store marker/i);
    });

    it("the real intermediate in the root position is not the pinned root", async () => {
      const jws = await sign(leaf.marked, [leaf.marked.b64, REAL_WWDR_G6_DER_B64, REAL_WWDR_G6_DER_B64]);
      await expect(verifyAppleJws(jws)).rejects.toThrow(/not anchored/i);
    });
  });
});
