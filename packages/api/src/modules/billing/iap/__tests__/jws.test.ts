import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompactSign, importPKCS8 } from "jose";
import { verifyAppleJws, JwsVerificationError, certificateExtensionOids } from "../jws";

// Builds a real EC P-256 cert chain (root → intermediate → leaf) with
// openssl so we can exercise verifyAppleJws end-to-end the way Apple's
// App Store Server Notification x5c chain works, without pinning the real
// Apple root. If openssl is unavailable the suite is skipped.
let opensslAvailable = true;
try {
  execFileSync("openssl", ["version"], { stdio: "ignore" });
} catch {
  opensslAvailable = false;
}

function pemBodyToDerB64(pem: string): string {
  return pem
    .replace(/-----BEGIN CERTIFICATE-----/g, "")
    .replace(/-----END CERTIFICATE-----/g, "")
    .replace(/\s+/g, "");
}

const d = opensslAvailable ? describe : describe.skip;

// BRA-299 (A1): the marker extensions Apple puts in its App Store signing chain (the same ones Apple's own
// server libraries require): the leaf carries 1.2.840.113635.100.6.11.1, the intermediate 1.2.840.113635.100.6.2.1.
const APPLE_LEAF_OID = "1.2.840.113635.100.6.11.1";
const APPLE_INT_OID = "1.2.840.113635.100.6.2.1";

d("verifyAppleJws", () => {
  let dir: string;
  let rootPem: string;
  let intPem: string;
  let leafPem: string;
  let leafPk8: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "jws-test-"));
    const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });

    // Root (self-signed CA)
    ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "root.key"]);
    ssl(["req", "-x509", "-new", "-key", "root.key", "-sha256", "-days", "3650",
      "-subj", "/CN=Test Apple Root", "-out", "root.pem"]);
    rootPem = readFileSync(join(dir, "root.pem"), "utf8");
    // The default chain carries what Apple's real chain carries: the App Store marker OIDs and a CA intermediate.
    const good = buildPair("good", { intOid: APPLE_INT_OID, intCa: true, leafOid: APPLE_LEAF_OID, leafCa: false });
    intPem = good.intPem;
    leafPem = good.leafPem;
    leafPk8 = good.leafPk8;
  });

  /** A root-anchored intermediate + leaf pair with chosen extensions (variants for the negative tests). */
  function buildPair(
    tag: string,
    v: { intOid: string | null; intCa: boolean; leafOid: string | null; leafCa: boolean },
  ): { intPem: string; leafPem: string; leafPk8: string } {
    const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
    const ext = (ca: boolean, oid: string | null) =>
      [`basicConstraints=critical,CA:${ca ? "TRUE" : "FALSE"}`, ...(oid ? [`${oid}=ASN1:NULL`] : [])].join("\n") + "\n";
    writeFileSync(join(dir, `${tag}-int.ext`), ext(v.intCa, v.intOid));
    writeFileSync(join(dir, `${tag}-leaf.ext`), ext(v.leafCa, v.leafOid));
    ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${tag}-int.key`]);
    ssl(["req", "-new", "-key", `${tag}-int.key`, "-subj", "/CN=Test Apple Intermediate", "-out", `${tag}-int.csr`]);
    ssl(["x509", "-req", "-in", `${tag}-int.csr`, "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial",
      "-days", "3650", "-sha256", "-extfile", `${tag}-int.ext`, "-out", `${tag}-int.pem`]);
    ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${tag}-leaf.key`]);
    ssl(["req", "-new", "-key", `${tag}-leaf.key`, "-subj", "/CN=Test Apple Leaf", "-out", `${tag}-leaf.csr`]);
    ssl(["x509", "-req", "-in", `${tag}-leaf.csr`, "-CA", `${tag}-int.pem`, "-CAkey", `${tag}-int.key`, "-CAcreateserial",
      "-days", "3650", "-sha256", "-extfile", `${tag}-leaf.ext`, "-out", `${tag}-leaf.pem`]);
    ssl(["pkcs8", "-topk8", "-nocrypt", "-in", `${tag}-leaf.key`, "-out", `${tag}-leaf.pk8`]);
    return {
      intPem: readFileSync(join(dir, `${tag}-int.pem`), "utf8"),
      leafPem: readFileSync(join(dir, `${tag}-leaf.pem`), "utf8"),
      leafPk8: readFileSync(join(dir, `${tag}-leaf.pk8`), "utf8"),
    };
  }

  async function signJws(payload: object, x5c: string[], pk8: string = leafPk8): Promise<string> {
    const key = await importPKCS8(pk8, "ES256");
    return new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
      .setProtectedHeader({ alg: "ES256", x5c })
      .sign(key);
  }

  // ── BR-P0-004 / F-8: unauthenticated CPU amplifier ──────────────────────
  //
  // The /billing/iap/apple/notify route was unreachable for months (shadowed by
  // billingRouter's auth), so this was never exercised in production. Making it
  // reachable exposed it: x5c had NO length cap, and the pairwise
  // certs[i].verify(certs[i+1].publicKey) loop ran BEFORE the cheap
  // trusted-root anchoring check. A self-signed cert verifies against its own
  // key, so N identical self-signed certs bought N-1 real ECDSA verifications
  // per unauthenticated request — ~80ms of single-threaded event-loop CPU at
  // the 1mb body limit, enough for a handful of IPs to stall the API for every
  // tenant.
  it("rejects an oversized x5c chain outright, before verifying any pair", async () => {
    const bloat = Array.from({ length: 200 }, () => pemBodyToDerB64(rootPem));
    const jws = await signJws({ a: 1 }, bloat);
    await expect(verifyAppleJws(jws, { trustedRootsPem: [rootPem] })).rejects.toThrow(
      /exactly 3 certificates/i,
    );
  });

  it("still accepts Apple's real chain depth (leaf + intermediate + root)", async () => {
    const jws = await signJws({ ok: true }, [
      pemBodyToDerB64(leafPem),
      pemBodyToDerB64(intPem),
      pemBodyToDerB64(rootPem),
    ]);
    await expect(verifyAppleJws(jws, { trustedRootsPem: [rootPem] })).resolves.toMatchObject({
      ok: true,
    });
  });

  it("checks trusted-root anchoring BEFORE the pairwise chain walk", async () => {
    // A self-signed cert repeated is internally consistent, so the pairwise
    // loop would happily verify every pair and only fail at anchoring. If the
    // error says "not anchored" rather than "chain is broken", the cheap check
    // ran first — which is what makes the amplifier unprofitable.
    // (Since BRA-299 the cheap structural marker checks run even earlier, so the repeated cert must be a
    // correctly marked leaf + intermediate. [leaf, int, int]: the pairwise walk would fail at int→int ("broken")
    // if it ran first; trusting an unrelated root makes anchoring the first failing check.)
    const otherDir = mkdtempSync(join(tmpdir(), "jws-order-"));
    execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "o.key"], { cwd: otherDir, stdio: "pipe" });
    execFileSync("openssl", ["req", "-x509", "-new", "-key", "o.key", "-sha256", "-days", "3650", "-subj", "/CN=Other Root", "-out", "o.pem"], { cwd: otherDir, stdio: "pipe" });
    const otherRoot = readFileSync(join(otherDir, "o.pem"), "utf8");
    rmSync(otherDir, { recursive: true, force: true });
    const jws = await signJws({ a: 1 }, [pemBodyToDerB64(leafPem), pemBodyToDerB64(intPem), pemBodyToDerB64(intPem)]);
    await expect(verifyAppleJws(jws, { trustedRootsPem: [otherRoot] })).rejects.toThrow(
      /not anchored to a trusted root/i,
    );
  });

  it("accepts a valid chain anchored to the trusted root and returns the payload", async () => {
    const jws = await signJws({ hello: "world", n: 42 }, [
      pemBodyToDerB64(leafPem),
      pemBodyToDerB64(intPem),
      pemBodyToDerB64(rootPem),
    ]);
    const payload = await verifyAppleJws(jws, { trustedRootsPem: [rootPem] });
    expect(payload).toMatchObject({ hello: "world", n: 42 });
  });

  // ── BRA-299 / teyit 2: EXACTLY leaf, intermediate, root ──────────────────
  //
  // Anyone who holds ANY CA certificate under Apple's root (an intermediate that carries the marker, or one
  // signed by such an intermediate) could put his own certificate in the middle of the chain and add the marker
  // extensions to certificates he issues himself. Like Apple's app-store-server-library, the chain is exactly
  // three certificates: leaf directly signed by the intermediate, intermediate directly signed by the pinned root,
  // and the third certificate IS the pinned root.
  describe("exactly three certificates (leaf, intermediate, pinned root)", () => {
    let atk1: { pem: string; pk8: string; pemFile: string; keyFile: string };
    let atk2: { pem: string; pk8: string; pemFile: string; keyFile: string };
    let leafFromAtk1: { pem: string; pk8: string };
    let leafFromAtk2: { pem: string; pk8: string };
    const issue = (tag: string, issuerPemFile: string, issuerKeyFile: string, ca: boolean, oid: string | null) => {
      const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
      writeFileSync(
        join(dir, `${tag}.ext`),
        [`basicConstraints=critical,CA:${ca ? "TRUE" : "FALSE"}`, ...(oid ? [`${oid}=ASN1:NULL`] : [])].join("\n") + "\n",
      );
      ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${tag}.key`]);
      ssl(["req", "-new", "-key", `${tag}.key`, "-subj", `/CN=Attacker ${tag}`, "-out", `${tag}.csr`]);
      ssl(["x509", "-req", "-in", `${tag}.csr`, "-CA", issuerPemFile, "-CAkey", issuerKeyFile, "-CAcreateserial",
        "-days", "3650", "-sha256", "-extfile", `${tag}.ext`, "-out", `${tag}.pem`]);
      ssl(["pkcs8", "-topk8", "-nocrypt", "-in", `${tag}.key`, "-out", `${tag}.pk8`]);
      return {
        pem: readFileSync(join(dir, `${tag}.pem`), "utf8"),
        pk8: readFileSync(join(dir, `${tag}.pk8`), "utf8"),
        pemFile: `${tag}.pem`,
        keyFile: `${tag}.key`,
      };
    };
    const b = pemBodyToDerB64;
    const verify = (jws: string) => verifyAppleJws(jws, { trustedRootsPem: [rootPem] });

    beforeAll(() => {
      // an attacker-controlled CA with the markers, issued by the LEGITIMATE marked intermediate ("good-int")
      atk1 = issue("atk1", "good-int.pem", "good-int.key", true, APPLE_INT_OID);
      atk2 = issue("atk2", atk1.pemFile, atk1.keyFile, true, APPLE_INT_OID);
      leafFromAtk1 = issue("atk-leaf1", atk1.pemFile, atk1.keyFile, false, APPLE_LEAF_OID);
      leafFromAtk2 = issue("atk-leaf2", atk2.pemFile, atk2.keyFile, false, APPLE_LEAF_OID);
    });

    it("rejects a FOUR certificate chain with an attacker-issued CA in the middle", async () => {
      const jws = await signJws({ forged: 1 }, [b(leafFromAtk1.pem), b(atk1.pem), b(intPem), b(rootPem)], leafFromAtk1.pk8);
      await expect(verify(jws)).rejects.toThrow(/exactly 3/i);
    });

    it("rejects a FIVE certificate chain with two attacker-issued CAs in the middle", async () => {
      const jws = await signJws({ forged: 1 }, [b(leafFromAtk2.pem), b(atk2.pem), b(atk1.pem), b(intPem), b(rootPem)], leafFromAtk2.pk8);
      await expect(verify(jws)).rejects.toThrow(/exactly 3/i);
    });

    // BRA-538: a valid chain with ONE extra certificate pushed in at each possible position (length 4). The
    // extra certificate is a FOREIGN CA (its own self-signed root): the exact length check must refuse it
    // before any marker, anchoring or pair check is reached.
    it("rejects a valid chain with a foreign intermediate inserted at any position (length 4)", async () => {
      const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
      ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "foreign.key"]);
      ssl(["req", "-x509", "-new", "-key", "foreign.key", "-sha256", "-days", "3650", "-subj", "/CN=Foreign CA",
        "-addext", `basicConstraints=critical,CA:TRUE`, "-out", "foreign.pem"]);
      const foreign = readFileSync(join(dir, "foreign.pem"), "utf8");
      // genuine pieces: leaf (signed by the real intermediate), real intermediate, pinned root
      const positions: string[][] = [
        [b(leafPem), b(foreign), b(intPem), b(rootPem)], // between leaf and intermediate
        [b(leafPem), b(intPem), b(foreign), b(rootPem)], // between intermediate and root
        [b(foreign), b(leafPem), b(intPem), b(rootPem)], // in front of the leaf
      ];
      for (const x5c of positions) {
        await expect(verify(await signJws({ forged: 1 }, x5c))).rejects.toThrow(/exactly 3/i);
      }
      // the same genuine chain without the extra certificate still verifies (the test is not vacuous)
      await expect(verify(await signJws({ ok: 1 }, [b(leafPem), b(intPem), b(rootPem)]))).resolves.toMatchObject({ ok: 1 });
    });

    it("rejects a three certificate chain whose intermediate is NOT signed directly by the pinned root", async () => {
      const jws = await signJws({ forged: 1 }, [b(leafFromAtk1.pem), b(atk1.pem), b(rootPem)], leafFromAtk1.pk8);
      await expect(verify(jws)).rejects.toThrow(/chain is broken/i);
    });

    it("rejects a three certificate chain whose third certificate is not the pinned root itself", async () => {
      // leaf, intermediate, and a DIFFERENT certificate signed by the root in the root position
      const jws = await signJws({ forged: 1 }, [b(leafPem), b(intPem), b(intPem)]);
      await expect(verify(jws)).rejects.toThrow(/not anchored/i);
    });

    it("certificateExtensionOids refuses damaged DER with a JwsVerificationError, never a crash or a hang", () => {
      const bad = [
        Buffer.from([0x30]),
        Buffer.from([0x30, 0x82, 0xff, 0xff]),
        Buffer.from([0x30, 0x80, 0x00]),
        Buffer.from([0x30, 0x03, 0x30, 0x01]),
      ];
      for (const raw of bad) {
        expect(() => certificateExtensionOids({ raw } as unknown as import("node:crypto").X509Certificate)).toThrow(JwsVerificationError);
      }
    });

    it("rejects a three certificate chain whose names do not link (issuer of the lower is not the subject of the upper)", async () => {
      // same keys and signatures would verify, but a rebuilt chain with a foreign subject must not pass: here the
      // leaf is signed by atk1 yet presented above the legitimate intermediate (names and signature both differ)
      const jws = await signJws({ forged: 1 }, [b(leafFromAtk1.pem), b(intPem), b(rootPem)], leafFromAtk1.pk8);
      await expect(verify(jws)).rejects.toThrow(/chain is broken/i);
    });

    it("rejects a chain where ONLY the name link is wrong (the signature verifies, the issuer name does not match)", async () => {
      // The intermediate is re-issued by the real root with the SAME key but another subject name. The leaf's
      // signature verifies against that key, so only the issuer/subject comparison can refuse it.
      const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
      ssl(["req", "-new", "-key", "good-int.key", "-subj", "/CN=Renamed Intermediate", "-out", "renamed-int.csr"]);
      ssl(["x509", "-req", "-in", "renamed-int.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial",
        "-days", "3650", "-sha256", "-extfile", "good-int.ext", "-out", "renamed-int.pem"]);
      const renamed = readFileSync(join(dir, "renamed-int.pem"), "utf8");
      const jws = await signJws({ forged: 1 }, [b(leafPem), b(renamed), b(rootPem)]);
      await expect(verify(jws)).rejects.toThrow(/chain is broken/i);
    });

    it("rejects a two certificate chain (no root, or no intermediate)", async () => {
      await expect(verify(await signJws({ a: 1 }, [b(leafPem), b(intPem)]))).rejects.toThrow(/exactly 3/i);
      await expect(verify(await signJws({ a: 1 }, [b(leafPem), b(rootPem)]))).rejects.toThrow(/exactly 3/i);
    });
  });

  it("accepts a chain that also includes the root cert", async () => {
    const jws = await signJws({ ok: true }, [
      pemBodyToDerB64(leafPem),
      pemBodyToDerB64(intPem),
      pemBodyToDerB64(rootPem),
    ]);
    const payload = await verifyAppleJws(jws, { trustedRootsPem: [rootPem] });
    expect(payload).toMatchObject({ ok: true });
  });

  it("rejects when the chain is NOT anchored to the trusted root", async () => {
    const jws = await signJws({ x: 1 }, [pemBodyToDerB64(leafPem), pemBodyToDerB64(intPem), pemBodyToDerB64(rootPem)]);
    // Trust a different (unrelated) root → must fail to anchor.
    const otherDir = mkdtempSync(join(tmpdir(), "jws-other-"));
    execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "o.key"], { cwd: otherDir, stdio: "pipe" });
    execFileSync("openssl", ["req", "-x509", "-new", "-key", "o.key", "-sha256", "-days", "3650", "-subj", "/CN=Other Root", "-out", "o.pem"], { cwd: otherDir, stdio: "pipe" });
    const otherRoot = readFileSync(join(otherDir, "o.pem"), "utf8");
    await expect(verifyAppleJws(jws, { trustedRootsPem: [otherRoot] })).rejects.toBeInstanceOf(JwsVerificationError);
    rmSync(otherDir, { recursive: true, force: true });
  });

  it("rejects a tampered payload (signature mismatch)", async () => {
    const jws = await signJws({ amount: 1 }, [pemBodyToDerB64(leafPem), pemBodyToDerB64(intPem), pemBodyToDerB64(rootPem)]);
    const parts = jws.split(".");
    // Replace the payload segment with a different (validly-encoded) one.
    const forgedPayload = Buffer.from(JSON.stringify({ amount: 999999 }))
      .toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const forged = `${parts[0]}.${forgedPayload}.${parts[2]}`;
    await expect(verifyAppleJws(forged, { trustedRootsPem: [rootPem] })).rejects.toBeInstanceOf(JwsVerificationError);
  });

  it("rejects a missing x5c chain", async () => {
    const key = await importPKCS8(leafPk8, "ES256");
    const jws = await new CompactSign(new TextEncoder().encode(JSON.stringify({ a: 1 })))
      .setProtectedHeader({ alg: "ES256" })
      .sign(key);
    await expect(verifyAppleJws(jws, { trustedRootsPem: [rootPem] })).rejects.toThrow(/x5c/i);
  });

  it("rejects a non-ES256 algorithm", async () => {
    // Hand-craft a header claiming alg:none with an x5c present.
    const header = Buffer.from(JSON.stringify({ alg: "none", x5c: [pemBodyToDerB64(leafPem)] }))
      .toString("base64url");
    const body = Buffer.from(JSON.stringify({ a: 1 })).toString("base64url");
    await expect(verifyAppleJws(`${header}.${body}.`, { trustedRootsPem: [rootPem] }))
      .rejects.toThrow(/alg/i);
  });

  it.each(["HS256", "ES384", "RS256"])("rejects the %s algorithm (only ES256 is pinned)", async (alg) => {
    const header = Buffer.from(JSON.stringify({ alg, x5c: [pemBodyToDerB64(leafPem), pemBodyToDerB64(intPem), pemBodyToDerB64(rootPem)] }))
      .toString("base64url");
    const body = Buffer.from(JSON.stringify({ a: 1 })).toString("base64url");
    await expect(verifyAppleJws(`${header}.${body}.AAAA`, { trustedRootsPem: [rootPem] })).rejects.toThrow(/Unexpected JWS alg/i);
  });

  it("without trustedRootsPem the pinned Apple root applies: a chain from a test root is refused as not anchored", async () => {
    const jws = await signJws({ a: 1 }, [pemBodyToDerB64(leafPem), pemBodyToDerB64(intPem), pemBodyToDerB64(rootPem)]);
    await expect(verifyAppleJws(jws)).rejects.toThrow(/not anchored to a trusted root/i);
  });

  // ── BRA-299 / r3b K-1: every x5c element is checked as bounded text BEFORE anything parses it ──
  //
  // The header is attacker controlled (this endpoint is unauthenticated). An element like {"length":100000000}
  // is array-like to Buffer.from, which allocated and filled that many bytes (seconds of blocked event loop for
  // a request of about 120 bytes) before the certificate parser finally refused it.
  describe("x5c elements must be bounded text (K-1)", () => {
    const rawJws = (x5c: unknown[]) => {
      const header = Buffer.from(JSON.stringify({ alg: "ES256", x5c })).toString("base64url");
      const body = Buffer.from(JSON.stringify({ a: 1 })).toString("base64url");
      return `${header}.${body}.AAAA`;
    };
    const good = () => [pemBodyToDerB64(leafPem), pemBodyToDerB64(intPem), pemBodyToDerB64(rootPem)];

    it.each([
      ["an array-like object with a huge length", { length: 100_000_000 }],
      ["an empty object", {}],
      ["a number", 12345],
      ["null", null],
      ["a nested array", ["AAAA"]],
      ["a boolean", true],
    ])("refuses %s as an element, quickly and before parsing", async (_name, bad) => {
      for (const pos of [0, 1, 2]) {
        const x5c: unknown[] = good();
        x5c[pos] = bad;
        const started = Date.now();
        await expect(verifyAppleJws(rawJws(x5c), { trustedRootsPem: [rootPem] })).rejects.toThrow(/x5c element must be a base64 string/i);
        expect(Date.now() - started).toBeLessThan(500);
      }
    });

    it("refuses an element above the length bound without decoding it", async () => {
      const x5c = good();
      x5c[1] = "A".repeat(8 * 1024 + 1);
      await expect(verifyAppleJws(rawJws(x5c), { trustedRootsPem: [rootPem] })).rejects.toThrow(/x5c element must be a base64 string/i);
    });

    it("refuses an empty string element", async () => {
      const x5c = good();
      x5c[0] = "";
      await expect(verifyAppleJws(rawJws(x5c), { trustedRootsPem: [rootPem] })).rejects.toThrow(/x5c element must be a base64 string/i);
    });

    it("real certificates stay far below the bound (the genuine chain still verifies)", async () => {
      for (const c of good()) expect(c.length).toBeLessThan(2048);
      const jws = await signJws({ ok: true }, good());
      await expect(verifyAppleJws(jws, { trustedRootsPem: [rootPem] })).resolves.toMatchObject({ ok: true });
    });
  });

  // ── BRA-299 / A1: a chain that merely reaches Apple's root is not enough ─────
  //
  // Apple issues other certificates under the same root (developer certificates under the WWDR intermediate,
  // for instance). Anyone holding such a certificate has a perfectly valid x5c chain to Apple Root CA - G3 and
  // could sign a forged notification. What marks an App Store signing chain is the marker extensions and the
  // CA flag of the intermediate; without them the chain must be refused.
  describe("Apple purpose markers (BRA-299)", () => {
    const sign = async (pair: { intPem: string; leafPem: string; leafPk8: string }) =>
      signJws({ a: 1 }, [pemBodyToDerB64(pair.leafPem), pemBodyToDerB64(pair.intPem), pemBodyToDerB64(rootPem)], pair.leafPk8);
    const verify = (jws: string) => verifyAppleJws(jws, { trustedRootsPem: [rootPem] });

    it("accepts the chain that carries both markers, a CA intermediate and a non-CA leaf", async () => {
      await expect(verify(await sign({ intPem, leafPem, leafPk8 }))).resolves.toMatchObject({ a: 1 });
    });

    it("rejects a root-anchored chain whose LEAF lacks the App Store leaf marker", async () => {
      const p = buildPair("noleaf", { intOid: APPLE_INT_OID, intCa: true, leafOid: null, leafCa: false });
      await expect(verify(await sign(p))).rejects.toThrow(/leaf certificate lacks the App Store marker/i);
    });

    it("rejects a chain whose INTERMEDIATE lacks the App Store intermediate marker", async () => {
      const p = buildPair("noint", { intOid: null, intCa: true, leafOid: APPLE_LEAF_OID, leafCa: false });
      await expect(verify(await sign(p))).rejects.toThrow(/intermediate certificate lacks the App Store marker/i);
    });

    it("rejects markers on the wrong certificates (leaf carries the intermediate marker)", async () => {
      const p = buildPair("swapped", { intOid: APPLE_LEAF_OID, intCa: true, leafOid: APPLE_INT_OID, leafCa: false });
      await expect(verify(await sign(p))).rejects.toBeInstanceOf(JwsVerificationError);
    });

    it("rejects an intermediate that is not a CA", async () => {
      const p = buildPair("nonca", { intOid: APPLE_INT_OID, intCa: false, leafOid: APPLE_LEAF_OID, leafCa: false });
      await expect(verify(await sign(p))).rejects.toThrow(/intermediate .* not a CA/i);
    });

    it("rejects a leaf that is itself a CA", async () => {
      const p = buildPair("leafca", { intOid: APPLE_INT_OID, intCa: true, leafOid: APPLE_LEAF_OID, leafCa: true });
      await expect(verify(await sign(p))).rejects.toThrow(/leaf .* must not be a CA/i);
    });

    it("rejects a chain in the wrong order (the marked intermediate first)", async () => {
      const jws = await signJws({ a: 1 }, [pemBodyToDerB64(intPem), pemBodyToDerB64(leafPem), pemBodyToDerB64(rootPem)]);
      await expect(verify(jws)).rejects.toBeInstanceOf(JwsVerificationError);
    });
  });

  it("rejects certs outside their validity window", async () => {
    const jws = await signJws({ a: 1 }, [pemBodyToDerB64(leafPem), pemBodyToDerB64(intPem), pemBodyToDerB64(rootPem)]);
    // A clock far in the future → leaf/intermediate expired.
    await expect(
      verifyAppleJws(jws, { trustedRootsPem: [rootPem], now: new Date("2099-01-01T00:00:00Z") }),
    ).rejects.toThrow(/valid/i);
  });
});
