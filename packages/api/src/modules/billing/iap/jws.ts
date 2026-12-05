/**
 * Apple JWS (JSON Web Signature) x5c chain verification.
 *
 * FINDINGS C1 — App Store Server Notifications V2 arrive at our
 * UNAUTHENTICATED `/billing/iap/apple/notify` endpoint as an attacker-
 * reachable `signedPayload`. The previous code base64-decoded the JWS
 * payload WITHOUT verifying Apple's signature (apple.ts `decodeJws`,
 * acknowledged as SEC-001), so anyone who could POST to the endpoint
 * supplied an arbitrary `originalTransactionId`/`productId` that then
 * drove a Server-API re-fetch and a tenant plan mutation.
 *
 * This module verifies that a JWS was actually signed by Apple:
 *   1. the protected header carries an `x5c` chain of EXACTLY three certificates (leaf, intermediate, root);
 *   2. every cert is within its validity window;
 *   3. purpose (BRA-299): the leaf carries Apple's App Store leaf marker OID and is not a CA, the
 *      intermediate carries Apple's intermediate marker OID and is a CA;
 *   4. the third certificate IS Apple Root CA - G3 (pinned below, byte-identical);
 *   5. the leaf is signed directly by the intermediate and the intermediate directly by the root (issuer
 *      and subject names linked, signature checked);
 *   6. the JWS signature verifies against the leaf certificate's key.
 *
 * Only used on the notification (push) path — the Server-API response
 * path in apple.ts is authenticated by our outbound HTTPS request, so it
 * does not need x5c verification (and Apple does not always populate x5c
 * there identically).
 */

import { importX509, compactVerify } from "jose";
import { X509Certificate } from "node:crypto";

// Apple Root CA - G3 (public). Source:
// https://www.apple.com/certificateauthority/AppleRootCA-G3.cer
// SHA-256 fingerprint:
// 63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79
export const APPLE_ROOT_CA_G3_PEM = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS
QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u
IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN
MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS
b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y
aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49
AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf
TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517
IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA
MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4
at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM
6BgD56KyKA==
-----END CERTIFICATE-----`;

/**
 * Upper bound (base64 characters) of one x5c element. Apple's real certificates are about 0.6 to 1 KB of
 * base64; 8 KB leaves generous headroom while keeping an unauthenticated request cheap to refuse.
 */
const X5C_ELEMENT_MAX_CHARS = 8 * 1024;

/**
 * BRA-299 (A1): the marker extensions of Apple's App Store signing chain (the same ones Apple's own server
 * libraries require). Reaching Apple Root CA - G3 alone proves nothing about PURPOSE: Apple issues other
 * certificates under the same root (developer certificates under the WWDR intermediate, for instance), and
 * their holders would otherwise have a valid chain for a forged notification.
 */
export const APPLE_LEAF_MARKER_OID = "1.2.840.113635.100.6.11.1";
export const APPLE_INTERMEDIATE_MARKER_OID = "1.2.840.113635.100.6.2.1";

export class JwsVerificationError extends Error {}

/**
 * BRA-301 r2: a chain that is genuinely Apple's (anchored, linked, signature verified) but outside its validity
 * window. Raised only AFTER the signature proof, so a forged request can never produce it; it usually means OUR
 * clock is wrong, which must never silently swallow a real notification (the route answers 503, Apple retries).
 */
export class JwsCertificateValidityError extends JwsVerificationError {
  /**
   * BRA-301 r3: what the VERIFIED payload says about time. `signedDate` is Apple's clock in ms (undefined if absent or
   * not a number); `validAtSignedDate` is whether every certificate of the chain was valid at that instant. The route
   * uses both to tell "our clock is wrong" from "an old genuine JWS is replayed".
   */
  constructor(
    message: string,
    readonly signedDate?: number,
    readonly validAtSignedDate: boolean = false,
  ) {
    super(message);
  }
}

/** Minimal DER reader: just enough to list the OIDs of a certificate's extensions (not the node API: it has none). */
function derTlv(buf: Buffer, off: number): { tag: number; start: number; end: number } {
  if (off + 2 > buf.length) throw new JwsVerificationError("JWS x5c contains an invalid certificate");
  const tag = buf[off]!;
  let len = buf[off + 1]!;
  let hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || off + 2 + n > buf.length) throw new JwsVerificationError("JWS x5c contains an invalid certificate");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[off + 2 + i]!;
    hdr = 2 + n;
  }
  const start = off + hdr;
  const end = start + len;
  if (end > buf.length) throw new JwsVerificationError("JWS x5c contains an invalid certificate");
  return { tag, start, end };
}

function derChildren(buf: Buffer, parent: { start: number; end: number }): Array<{ tag: number; start: number; end: number }> {
  const out: Array<{ tag: number; start: number; end: number }> = [];
  let off = parent.start;
  while (off < parent.end) {
    const t = derTlv(buf, off);
    out.push(t);
    off = t.end;
  }
  return out;
}

function oidToString(buf: Buffer, start: number, end: number): string {
  if (end <= start) return "";
  const arcs: number[] = [];
  let value = 0;
  for (let i = start; i < end; i++) {
    const b = buf[i]!;
    value = value * 128 + (b & 0x7f);
    if (!(b & 0x80)) {
      if (arcs.length === 0) arcs.push(Math.min(Math.floor(value / 40), 2), value - 40 * Math.min(Math.floor(value / 40), 2));
      else arcs.push(value);
      value = 0;
    }
  }
  return arcs.join(".");
}

/** OIDs of the X.509 extensions of a certificate (real extensions only: text elsewhere in the certificate never counts). */
export function certificateExtensionOids(cert: X509Certificate): Set<string> {
  const raw = cert.raw;
  const certSeq = derTlv(raw, 0);
  const tbs = derTlv(raw, certSeq.start);
  const oids = new Set<string>();
  for (const child of derChildren(raw, tbs)) {
    if (child.tag !== 0xa3) continue; // [3] EXPLICIT extensions
    const extsSeq = derTlv(raw, child.start);
    for (const ext of derChildren(raw, extsSeq)) {
      const first = derTlv(raw, ext.start);
      if (first.tag === 0x06) oids.add(oidToString(raw, first.start, first.end));
    }
  }
  return oids;
}

/** BRA-301 r2: a certificate whose extensions cannot be read is a bad certificate (class a), never an unexpected error. */
function safeExtensionOids(cert: X509Certificate): Set<string> {
  try {
    return certificateExtensionOids(cert);
  } catch {
    throw new JwsVerificationError("JWS certificate extensions are unreadable");
  }
}

export interface VerifyJwsOptions {
  /** Trusted root certs (PEM). Defaults to the pinned Apple Root CA - G3.
   *  Overridable so tests can anchor a locally-generated chain. */
  trustedRootsPem?: string[];
  /** Clock for validity-window checks. Defaults to the current time. */
  now?: Date;
}

function b64urlToJson(b64url: string): Record<string, unknown> {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  return JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8")) as Record<string, unknown>;
}

/**
 * Verify an Apple-signed compact JWS and return its decoded payload.
 * Throws `JwsVerificationError` on any structural, chain, validity, or
 * signature failure. ES256 only (the algorithm Apple uses).
 */
export async function verifyAppleJws(
  jws: string,
  opts: VerifyJwsOptions = {},
): Promise<Record<string, unknown>> {
  if (typeof jws !== "string") throw new JwsVerificationError("JWS is not a string");
  const parts = jws.split(".");
  if (parts.length !== 3) throw new JwsVerificationError("Invalid JWS shape");

  let header: { alg?: string; x5c?: unknown };
  try {
    header = b64urlToJson(parts[0]) as { alg?: string; x5c?: unknown };
  } catch {
    throw new JwsVerificationError("Invalid JWS header");
  }
  // Pin the algorithm — never let the header downgrade us to "none" or
  // an unexpected curve.
  if (typeof header !== "object" || header === null || Array.isArray(header)) {
    throw new JwsVerificationError("Invalid JWS header");
  }
  if (header.alg !== "ES256") {
    throw new JwsVerificationError(`Unexpected JWS alg: ${String(header.alg)}`);
  }
  if (!Array.isArray(header.x5c) || header.x5c.length < 2) {
    throw new JwsVerificationError("JWS missing x5c certificate chain");
  }
  // EXACTLY leaf, intermediate, root (BRA-299 teyit 2; as Apple's own app-store-server-library requires).
  // Any longer chain lets a holder of an Apple-rooted CA certificate insert certificates he issued himself
  // (with the marker extensions) between the leaf and the real intermediate; any shorter one has no
  // intermediate or no root to check. The fixed length also bounds the work an unauthenticated caller can buy
  // (this endpoint is a public webhook, see the F-8 tests in __tests__/jws.test.ts). Checked before any
  // certificate is parsed.
  if (header.x5c.length !== 3) {
    throw new JwsVerificationError("JWS x5c chain must have exactly 3 certificates (leaf, intermediate, root)");
  }
  // BRA-299 (r3b K-1): the header is attacker controlled, so each element is checked as bounded text BEFORE
  // anything decodes it. An array-like object such as {"length":100000000} is accepted by Buffer.from, which
  // allocated and filled that many bytes (seconds of blocked event loop for a ~120 byte request).
  for (const el of header.x5c as unknown[]) {
    if (typeof el !== "string" || el.length === 0 || el.length > X5C_ELEMENT_MAX_CHARS) {
      throw new JwsVerificationError(
        `JWS x5c element must be a base64 string of at most ${X5C_ELEMENT_MAX_CHARS} characters`,
      );
    }
  }

  let certs: X509Certificate[];
  try {
    certs = (header.x5c as string[]).map((b64) => new X509Certificate(Buffer.from(b64, "base64")));
  } catch {
    throw new JwsVerificationError("JWS x5c contains an invalid certificate");
  }

  // BRA-299 (A1): purpose of the chain, before any signature work (cheap, structural). Apple's order is
  // leaf, intermediate, root: the leaf must carry the App Store leaf marker and must not be a CA; the
  // intermediate must carry the App Store intermediate marker and be a CA.
  const leafCert = certs[0]!;
  const intermediateCert = certs[1]!;
  if (leafCert.ca) {
    throw new JwsVerificationError("JWS leaf certificate must not be a CA");
  }
  if (!safeExtensionOids(leafCert).has(APPLE_LEAF_MARKER_OID)) {
    throw new JwsVerificationError("JWS leaf certificate lacks the App Store marker");
  }
  if (!intermediateCert.ca) {
    throw new JwsVerificationError("JWS intermediate certificate is not a CA");
  }
  if (!safeExtensionOids(intermediateCert).has(APPLE_INTERMEDIATE_MARKER_OID)) {
    throw new JwsVerificationError("JWS intermediate certificate lacks the App Store marker");
  }

  // Anchoring is checked FIRST, before the pairwise walk. Order matters for
  // cost, not correctness: a chain of N identical self-signed certs is
  // internally consistent, so the pairwise loop would perform N-1 real ECDSA
  // verifications before anything rejected it. Anchoring is at most
  // len(trustedRoots) verifications and eliminates that amplification.
  const trustedRoots = (opts.trustedRootsPem ?? [APPLE_ROOT_CA_G3_PEM]).map(
    (pem) => new X509Certificate(pem),
  );
  const top = certs[certs.length - 1]!;
  // BRA-299 (teyit 2): the third certificate must BE a pinned root (byte-identical), not merely be signed by
  // one: a certificate signed by the root in the root position is just another intermediate.
  const anchored = trustedRoots.some((root) => top.raw.equals(root.raw));
  if (!anchored) {
    throw new JwsVerificationError("JWS x5c chain is not anchored to a trusted root");
  }

  // Each cert must be signed by the next one up the chain. BRA-301 r3 (S2): a certificate of an unauthenticated
  // caller whose key cannot be read (unknown SPKI algorithm) makes the OpenSSL getters throw a plain Error; that is
  // a bad chain, never an unexpected error.
  try {
    for (let i = 0; i < certs.length - 1; i++) {
      // signature AND name linkage (issuer of the lower = subject of the upper), as Apple's own library does
      if (certs[i]!.issuer !== certs[i + 1]!.subject || !certs[i]!.verify(certs[i + 1]!.publicKey)) {
        throw new JwsVerificationError("JWS x5c chain is broken");
      }
    }
  } catch (e) {
    if (e instanceof JwsVerificationError) throw e;
    throw new JwsVerificationError("JWS x5c chain is broken");
  }

  // Finally verify the JWS signature against the leaf certificate.
  let leafKey;
  try {
    leafKey = await importX509(certs[0]!.toString(), "ES256");
  } catch {
    throw new JwsVerificationError("Could not import leaf certificate key");
  }
  let verifiedPayload: Uint8Array;
  try {
    verifiedPayload = (await compactVerify(jws, leafKey)).payload;
  } catch {
    throw new JwsVerificationError("JWS signature verification failed");
  }

  let decoded: Record<string, unknown>;
  try {
    decoded = JSON.parse(Buffer.from(verifiedPayload).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new JwsVerificationError("JWS payload is not JSON");
  }

  // Validity window LAST (BRA-301 r2): only a chain that is anchored, linked and signature-verified can fail here,
  // so this failure is distinguishable from a forgery (see JwsCertificateValidityError). r3: the error also says
  // what the verified payload's own `signedDate` was and whether the chain was valid then.
  const now = opts.now ?? new Date();
  const validAt = (at: Date) => certs.every((c) => at >= new Date(c.validFrom) && at <= new Date(c.validTo));
  if (!validAt(now)) {
    const raw = decoded !== null && typeof decoded === "object" ? (decoded as { signedDate?: unknown }).signedDate : undefined;
    const signedDate = typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
    throw new JwsCertificateValidityError(
      "JWS certificate expired or not yet valid",
      signedDate,
      signedDate !== undefined && validAt(new Date(signedDate)),
    );
  }
  return decoded;
}
