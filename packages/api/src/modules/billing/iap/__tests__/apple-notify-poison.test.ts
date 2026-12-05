import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompactSign, importPKCS8 } from "jose";

/**
 * BRA-301 round 2 (PR #409 reviews): which requests may cost a ledger row, and what the answer is.
 *
 *   K1  the poison row key comes from the SIGNED bytes (header.payload), never from the signature segment, whose
 *       encoding jose reads loosely (spaces, "=", spare bits, s -> n-s). One genuine Apple signature must not
 *       be able to mint unlimited rows.
 *   K2  three classes: (a) signature/chain certainly invalid -> 200, no row; (b) signature verified, permanent
 *       refusal -> row as before; (c) everything else (our own fault) -> 503, no row, error log, counter.
 *
 * The chain is real (built with openssl, anchored with trustedRootsPem) and goes through the real
 * parseAppleNotification/verifyAppleJws; only the database ledger is a recorder.
 */
let opensslAvailable = true;
try {
  execFileSync("openssl", ["version"], { stdio: "ignore" });
} catch {
  opensslAvailable = false;
}
const d = opensslAvailable ? describe : describe.skip;

const m = vi.hoisted(() => ({
  prisma: {} as Record<string, unknown>,
  clock: { now: undefined as Date | undefined },
  roots: { pem: [] as string[] },
  mode: { override: undefined as undefined | ((s: string) => Promise<unknown>) },
  processIapDelivery: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  appleScopeRefusedCounter: { add: vi.fn() },
  appleNotifyRejectedCounter: { add: vi.fn() },
  env: {
    NODE_ENV: "test",
    IAP_DELIVERY_RELIABILITY_ENABLED: true,
    IAP_DELIVERY_MAX_ATTEMPTS: 3,
    GOOGLE_PLAY_PACKAGE_NAME: "com.braavolabs.app",
    APPLE_BUNDLE_ID: "com.braavolabs.app",
    APPLE_ASN_ACCEPTED_ENVIRONMENTS: undefined as string | undefined,
  },
}));

vi.mock("../../../../lib/db", () => ({ prisma: m.prisma, tenantTx: vi.fn() }));
vi.mock("../../../../lib/logger", () => ({ logger: m.logger }));
vi.mock("../../../../lib/telemetry", () => ({
  appleScopeRefusedCounter: m.appleScopeRefusedCounter,
  appleNotifyRejectedCounter: m.appleNotifyRejectedCounter,
}));
vi.mock("../../../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../../middleware/system-scope", () => ({
  systemScope: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../../config/env", () => ({ env: m.env }));
vi.mock("../google", () => ({
  parseGoogleRtdnEnvelope: vi.fn(),
  verifyGoogleReceipt: vi.fn(),
  acknowledgeGoogleReceipt: vi.fn(),
  verifyPubSubPushToken: vi.fn(),
}));
vi.mock("../../entitlement-ledger.service", () => ({
  GOOGLE_OBSERVATION_STALE: "stale",
  recordEntitlementEvent: vi.fn(),
  getEntitlementProjection: vi.fn(),
}));
vi.mock("../manual-review.service", () => ({
  ensureManualReviewCase: vi.fn(),
  getManualReviewCase: vi.fn(),
  hasPendingManualReviewCases: vi.fn().mockResolvedValue(false),
  manualReviewCaseId: vi.fn(() => "case"),
  transitionManualReviewCase: vi.fn(),
  validateManualReviewReason: vi.fn((r: string) => r),
}));
vi.mock("../../entitlement-mapping", () => ({
  NEW_SALE_IAP_PRODUCT_MAP: {},
  LEGACY_IAP_PRODUCT_MAP: {},
  resolveIapProductPlan: () => "INDIVIDUAL",
  mapIapVerify: vi.fn(),
  mapAppleNotify: vi.fn(),
  mapGoogleNotify: vi.fn(),
}));
// The REAL parser and verifier, anchored to the test root (the router calls parseAppleNotification(signedPayload)).
vi.mock("../apple", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../apple")>();
  return {
    ...actual,
    parseAppleNotification: (s: string) =>
      m.mode.override
        ? m.mode.override(s)
        : actual.parseAppleNotification(s, { trustedRootsPem: m.roots.pem, now: m.clock.now }),
  };
});
vi.mock("../delivery-ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../delivery-ledger")>();
  return { ...actual, processIapDelivery: m.processIapDelivery };
});

import { AppError } from "../../../../middleware/error";
import { IapPoisonDeliveryError, deliveryFingerprint } from "../delivery-ledger";
import { APPLE_ROOT_CA_G3_PEM, JwsCertificateValidityError, JwsVerificationError } from "../jws";
import { APPLE_SIGNED_PAYLOAD_MAX_CHARS } from "../limits";

const P256_N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const der = (pem: string) => pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");

d("Apple notify poison rows and error classes (BRA-301 r2)", () => {
  let dir: string;
  let x5c: string[];
  let leafPk8: string;
  let forgedX5c: string[];
  let forgedPk8: string;
  let server: http.Server;
  let baseUrl: string;

  const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });

  function buildChain(tag: string): { x5c: string[]; leafPk8: string; rootPem: string } {
    const ext = (ca: boolean, oid: string) =>
      `basicConstraints=critical,CA:${ca ? "TRUE" : "FALSE"}\n${oid}=ASN1:NULL\n`;
    writeFileSync(join(dir, `${tag}-int.ext`), ext(true, "1.2.840.113635.100.6.2.1"));
    writeFileSync(join(dir, `${tag}-leaf.ext`), ext(false, "1.2.840.113635.100.6.11.1"));
    ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${tag}-root.key`]);
    ssl(["req", "-x509", "-new", "-key", `${tag}-root.key`, "-sha256", "-days", "3650", "-subj", `/CN=${tag} Root`, "-out", `${tag}-root.pem`]);
    ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${tag}-int.key`]);
    ssl(["req", "-new", "-key", `${tag}-int.key`, "-subj", `/CN=${tag} Int`, "-out", `${tag}-int.csr`]);
    ssl(["x509", "-req", "-in", `${tag}-int.csr`, "-CA", `${tag}-root.pem`, "-CAkey", `${tag}-root.key`, "-CAcreateserial", "-days", "3650", "-sha256", "-extfile", `${tag}-int.ext`, "-out", `${tag}-int.pem`]);
    ssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${tag}-leaf.key`]);
    ssl(["req", "-new", "-key", `${tag}-leaf.key`, "-subj", `/CN=${tag} Leaf`, "-out", `${tag}-leaf.csr`]);
    ssl(["x509", "-req", "-in", `${tag}-leaf.csr`, "-CA", `${tag}-int.pem`, "-CAkey", `${tag}-int.key`, "-CAcreateserial", "-days", "3650", "-sha256", "-extfile", `${tag}-leaf.ext`, "-out", `${tag}-leaf.pem`]);
    ssl(["pkcs8", "-topk8", "-nocrypt", "-in", `${tag}-leaf.key`, "-out", `${tag}-leaf.pk8`]);
    const rd = (f: string) => readFileSync(join(dir, f), "utf8");
    return {
      x5c: [der(rd(`${tag}-leaf.pem`)), der(rd(`${tag}-int.pem`)), der(rd(`${tag}-root.pem`))],
      leafPk8: rd(`${tag}-leaf.pk8`),
      rootPem: rd(`${tag}-root.pem`),
    };
  }

  async function sign(payload: object, chain = x5c, pk8 = leafPk8): Promise<string> {
    const key = await importPKCS8(pk8, "ES256");
    return new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
      .setProtectedHeader({ alg: "ES256", x5c: chain })
      .sign(key);
  }

  /** A genuine, correctly signed notification of ANOTHER app: the signature verifies, the scope check refuses it. */
  async function signedOtherAppNotification(signedDate: number | null = Date.now()): Promise<string> {
    const tx = await sign({ bundleId: "com.someone.else", environment: "Sandbox", productId: "p", originalTransactionId: "1" });
    return sign({
      notificationType: "DID_RENEW",
      notificationUUID: "00000000-0000-4000-8000-000000000001",
      ...(signedDate === null ? {} : { signedDate }),
      data: { bundleId: "com.someone.else", environment: "Sandbox", signedTransactionInfo: tx },
    });
  }
  const DAY = 86_400_000;
  const FAR_FUTURE_CLOCK = () => new Date(Date.now() + 20 * 365 * DAY); // past every test certificate's validity

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "apple-poison-"));
    const good = buildChain("good");
    x5c = good.x5c;
    leafPk8 = good.leafPk8;
    m.roots.pem = [good.rootPem];
    const forged = buildChain("forged"); // a chain that is NOT anchored to the trusted root
    forgedX5c = forged.x5c;
    forgedPk8 = forged.leafPk8;

    const { iapRouter } = await import("../router");
    const app = express();
    app.use(express.json());
    app.use("/api/v1/billing/iap", iapRouter);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    m.clock.now = undefined;
    m.mode.override = undefined;
    m.env.IAP_DELIVERY_RELIABILITY_ENABLED = true;
    m.processIapDelivery.mockResolvedValue({ httpStatus: 200, disposition: "poisoned" });
  });

  async function post(signedPayload: unknown) {
    const res = await fetch(`${baseUrl}/api/v1/billing/iap/apple/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signedPayload }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
  const rowIds = () => m.processIapDelivery.mock.calls.map((c) => (c[0] as { deliveryId: string }).deliveryId);

  /** Five+ re-encodings of the SAME genuine signature that jose still verifies (or that we must refuse). */
  function variants(jws: string): string[] {
    const [h, p, s] = jws.split(".") as [string, string, string];
    const raw = Buffer.from(s, "base64url");
    const r = raw.subarray(0, 32);
    const sBig = BigInt("0x" + raw.subarray(32).toString("hex"));
    const flipped = Buffer.concat([r, Buffer.from((P256_N - sBig).toString(16).padStart(64, "0"), "hex")]);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastVariants = [...alphabet].filter((c) => c !== s.at(-1)).slice(0, 6).map((c) => `${h}.${p}.${s.slice(0, -1)}${c}`);
    return [
      `${h}.${p}.${s} `,
      `${h}.${p}.${s}\n`,
      `${h}.${p}.${s}==`,
      `${h}.${p}.${s.slice(0, 40)} ${s.slice(40)}`,
      `${h}.${p}.${s}${" ".repeat(5000)}`,
      `${h}.${p}.${b64u(flipped)}`,
      ...lastVariants,
    ];
  }

  describe("K1: the row key comes from the signed bytes", () => {
    it("the genuine notification of another app is recorded under sha256(header.payload), once", async () => {
      const jws = await signedOtherAppNotification();
      const [h, p] = jws.split(".");
      expect((await post(jws)).status).toBe(200);
      expect(rowIds()).toEqual([`poison:${deliveryFingerprint(`${h}.${p}`)}`]);
    });

    it("at least 5 re-encodings of one genuine signature give ONE row (or are refused), never a new row each", async () => {
      const jws = await signedOtherAppNotification();
      const all = [jws, ...variants(jws)];
      expect(all.length).toBeGreaterThanOrEqual(6);
      for (const v of all) await post(v);
      expect(new Set(rowIds()).size).toBe(1); // exactly one: the genuine base case is recorded, no re-encoding adds another
    });

    it("a signature segment outside the base64url alphabet, with padding or spaces, is unsigned: 200, no row, no parse", async () => {
      const jws = await signedOtherAppNotification();
      for (const v of [`${jws}==`, `${jws} `, `${jws}\n`]) {
        m.processIapDelivery.mockClear();
        const res = await post(v);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ok: false, reason: "apple_jws_invalid" });
        expect(m.processIapDelivery).not.toHaveBeenCalled();
      }
    });

    it("the old (flag off) route records its scope refusal under the same signed-bytes key", async () => {
      m.env.IAP_DELIVERY_RELIABILITY_ENABLED = false;
      const jws = await signedOtherAppNotification();
      const [h, p] = jws.split(".");
      await post(jws);
      for (const v of variants(jws)) await post(v);
      expect(new Set(rowIds())).toEqual(new Set([`poison:${deliveryFingerprint(`${h}.${p}`)}`]));
    });
  });

  describe("K2: three error classes", () => {
    const shaped = `${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(86)}`;

    it("(a) a certainly invalid signature or chain: 200, no row, warn APPLE_JWS_INVALID", async () => {
      m.mode.override = async () => {
        throw new AppError(401, "Apple notification signature invalid: x");
      };
      const res = await post(shaped);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: false, reason: "apple_jws_invalid" });
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ code: "APPLE_JWS_INVALID" }), expect.any(String));
      expect(m.logger.error).not.toHaveBeenCalled();
    });

    it("(a) a forged chain (not anchored to our root), even with an expired certificate, never reaches (c)", async () => {
      m.clock.now = new Date(Date.now() + 20 * 365 * 86_400_000); // past every certificate's validity
      const res = await post(await sign({ a: 1 }, forgedX5c, forgedPk8));
      expect(res.status).toBe(200);
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.logger.error).not.toHaveBeenCalled();
      expect(m.appleNotifyRejectedCounter.add).not.toHaveBeenCalled();
    });

    it("(a) a header that is JSON null is an invalid signature, not an unexpected error", async () => {
      const res = await post(`${b64u("null")}.${b64u("{}")}.${"A".repeat(86)}`);
      expect(res.status).toBe(200);
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.logger.error).not.toHaveBeenCalled();
    });

    it("(b) a verified permanent refusal still writes its row: scope, poison, missing transaction (400)", async () => {
      for (const err of [new IapPoisonDeliveryError("APPLE_NOTIFICATION_ID_MISSING"), new AppError(400, "missing transaction payload")]) {
        m.processIapDelivery.mockClear();
        m.mode.override = async () => {
          throw err;
        };
        const res = await post(shaped);
        expect(res.status).toBe(200);
        expect(m.processIapDelivery).toHaveBeenCalledTimes(1);
      }
      m.processIapDelivery.mockClear();
      m.mode.override = undefined;
      await post(await signedOtherAppNotification()); // real scope refusal
      expect(m.processIapDelivery).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["an unexpected error", () => new Error("boom")],
      ["a TypeError", () => new TypeError("x is undefined")],
      ["an inner JWS that did not verify", () => new JwsVerificationError("inner")],
      ["a certificate validity failure close to its signedDate (our clock)", () => new JwsCertificateValidityError("expired", Date.now(), true)],
      ["an AppError that is neither 400 nor 401", () => new AppError(500, "x")],
    ])("(c) %s: 503, no row, error log APPLE_NOTIFY_INTERNAL, counter", async (_n, make) => {
      m.mode.override = async () => {
        throw make();
      };
      const res = await post(shaped);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ ok: false, reason: "retry-required" });
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.logger.error).toHaveBeenCalledWith(expect.objectContaining({ code: "APPLE_NOTIFY_INTERNAL" }), expect.any(String));
      expect(m.appleNotifyRejectedCounter.add).toHaveBeenCalledWith(1, { reason: "internal" });
    });

    // S1, with the REAL verifier (test chain + the `now` option), not a stand-in error. The signature verifies; only
    // the validity window of the chain is the question, and the signed `signedDate` (Apple's clock) tells apart
    // "our clock is wrong / the certificate lapsed between retries" from "an old genuine JWS is being replayed".
    describe("S1: certificate validity window and signedDate", () => {
      const stale = (res: { status: number; body: Record<string, unknown> }) => {
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ok: false, reason: "apple_jws_invalid" });
        expect(m.processIapDelivery).not.toHaveBeenCalled();
        expect(m.logger.error).not.toHaveBeenCalled();
        expect(m.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ code: "APPLE_CERT_STALE" }), expect.any(String));
        expect(m.appleNotifyRejectedCounter.add).toHaveBeenCalledWith(1, { reason: "stale_certificate" });
        expect(m.appleNotifyRejectedCounter.add).not.toHaveBeenCalledWith(1, { reason: "internal" });
        expect(JSON.stringify([m.logger.warn.mock.calls, m.appleNotifyRejectedCounter.add.mock.calls])).not.toContain("com.someone.else");
      };

      it("signedDate within 4 days of now and the chain valid at signedDate: 503, no row, error log, counter internal (our clock)", async () => {
        const jws = await signedOtherAppNotification(Date.now());
        m.clock.now = FAR_FUTURE_CLOCK();
        // the router compares signedDate with the real clock; make the real clock "far future" too is not needed:
        // what matters is that the chain is expired for the verifier and valid at signedDate
        const res = await post(jws);
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ ok: false, reason: "retry-required" });
        expect(m.processIapDelivery).not.toHaveBeenCalled();
        expect(m.logger.error).toHaveBeenCalledWith(expect.objectContaining({ code: "APPLE_NOTIFY_INTERNAL" }), expect.any(String));
        expect(m.appleNotifyRejectedCounter.add).toHaveBeenCalledWith(1, { reason: "internal" });
      });

      it("signedDate far from now (a replayed old JWS), chain valid at signedDate: 200, no row, warn APPLE_CERT_STALE, no error log", async () => {
        const jws = await signedOtherAppNotification(Date.now() + 30 * DAY); // chain is valid then, but 30 days from now
        m.clock.now = FAR_FUTURE_CLOCK();
        stale(await post(jws));
      });

      it("the chain was already invalid at signedDate: 200, no row, stale", async () => {
        const jws = await signedOtherAppNotification(Date.now() - 30 * DAY); // before every certificate's notBefore
        m.clock.now = FAR_FUTURE_CLOCK();
        stale(await post(jws));
      });

      it("no signedDate in the signed payload: 200, no row, stale", async () => {
        const jws = await signedOtherAppNotification(null);
        m.clock.now = FAR_FUTURE_CLOCK();
        stale(await post(jws));
      });

      it("a signedDate that is not a number: 200, no row, stale", async () => {
        const tx = await sign({ bundleId: "com.someone.else", environment: "Sandbox" });
        const jws = await sign({ notificationType: "DID_RENEW", notificationUUID: "u", signedDate: "now", data: { signedTransactionInfo: tx } });
        m.clock.now = FAR_FUTURE_CLOCK();
        stale(await post(jws));
      });
    });

    // S2: nothing thrown BEFORE the signature proof may be class (c). An intermediate whose public key cannot be
    // read (an unknown key algorithm OID in its SPKI: OpenSSL parses it, the key getter throws) is a bad
    // certificate of an unauthenticated caller.
    it("S2: an intermediate certificate with an unreadable public key is class (a): 200, no row, no error log", async () => {
      const intDer = Buffer.from(x5c[1]!, "base64");
      const ecKeyOid = Buffer.from("06072a8648ce3d0201", "hex"); // id-ecPublicKey
      const at = intDer.indexOf(ecKeyOid);
      expect(at).toBeGreaterThan(0);
      const mutated = Buffer.from(intDer);
      mutated[at + 8] = 0x09; // an unknown algorithm OID of the same length
      const res = await post(await sign({ a: 1, signedDate: Date.now() }, [x5c[0]!, mutated.toString("base64"), x5c[2]!]));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: false, reason: "apple_jws_invalid" });
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.logger.error).not.toHaveBeenCalled();
      expect(m.appleNotifyRejectedCounter.add).not.toHaveBeenCalled();
    });

    // Pinned, deliberately (K2): a nested signed item (signedTransactionInfo) that does not verify is class (c), not (a).
    // It is reachable only behind a genuine OUTER Apple signature, so it is our side or Apple's change, never an
    // anonymous forger: 503 so Apple retries, no row, error log.
    it("the nested signed item failing to verify is class (c): 503, no row, error log (pinned)", async () => {
      const forgedInner = await sign({ bundleId: "com.braavolabs.app", environment: "Sandbox" }, forgedX5c, forgedPk8);
      const jws = await sign({ notificationType: "DID_RENEW", notificationUUID: "u", signedDate: Date.now(), data: { signedTransactionInfo: forgedInner } });
      const res = await post(jws);
      expect(res.status).toBe(503);
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.logger.error).toHaveBeenCalledWith(expect.objectContaining({ code: "APPLE_NOTIFY_INTERNAL" }), expect.any(String));
    });

    it("the log never carries the payload", async () => {
      m.mode.override = async () => {
        throw new Error("boom " + shaped);
      };
      await post(shaped);
      expect(JSON.stringify(m.logger.error.mock.calls)).not.toContain("cccccccccc");
    });
  });

  // K3: a realistic notification, built with Apple's REAL public intermediate (WWDR G6) and root (G3), passes the
  // cap. Only the leaf is a stand-in (a real leaf exists only inside a real Apple-signed payload): random bytes of
  // a chosen DER length, because only the LENGTH matters to the size gate. Three JWS (outer, transaction, renewal)
  // each carry their own three certificate chain, and the nested two are base64url-encoded again in the outer one.
  describe("K3: size gate on a realistic notification", () => {
    const src = readFileSync(join(__dirname, "jws-real-apple-chain.test.ts"), "utf8");
    const intermediateB64 = /REAL_WWDR_G6_DER_B64 =\s*"([A-Za-z0-9+/=]+)"/.exec(src)?.[1] ?? "";
    const rootB64 = der(APPLE_ROOT_CA_G3_PEM);

    const jws = (payload: object, leafDerBytes: number) => {
      const chain = [crypto.randomBytes(leafDerBytes).toString("base64"), intermediateB64, rootB64];
      const header = b64u(JSON.stringify({ alg: "ES256", kid: "ABCDE12345", x5c: chain }));
      return `${header}.${b64u(JSON.stringify(payload))}.${b64u(crypto.randomBytes(64))}`;
    };
    const notification = (leafDerBytes: number, long: boolean) => {
      const tx = jws({
        transactionId: "2000000123456789", originalTransactionId: "2000000123456789", bundleId: "com.braavolabs.app",
        productId: long ? "com.braavolabs.individual.monthly.with.a.very.long.product.identifier.x".repeat(2) : "com.braavolabs.individual.monthly",
        purchaseDate: 1796400000000, originalPurchaseDate: 1796400000000, expiresDate: 1799000000000, quantity: 1,
        type: "Auto-Renewable Subscription", appAccountToken: crypto.randomUUID(), inAppOwnershipType: "PURCHASED",
        signedDate: 1796400000000, environment: "Production", transactionReason: "RENEWAL", storefront: "TUR", storefrontId: "143480",
        price: 99990, currency: "TRY", ...(long ? { offerType: 1, offerIdentifier: "x".repeat(60), offerDiscountType: "PAY_AS_YOU_GO" } : {}),
      }, leafDerBytes);
      const renewal = jws({
        originalTransactionId: "2000000123456789", autoRenewProductId: "com.braavolabs.individual.monthly",
        productId: "com.braavolabs.individual.monthly", autoRenewStatus: 1, signedDate: 1796400000000, environment: "Production",
        recentSubscriptionStartDate: 1796400000000, renewalDate: 1799000000000,
        ...(long ? { winBackOfferIds: Array.from({ length: 10 }, (_, i) => `winback-${i}-${"y".repeat(40)}`) } : {}),
      }, leafDerBytes);
      return jws({
        notificationType: "DID_RENEW", subtype: "", notificationUUID: crypto.randomUUID(), version: "2.0", signedDate: 1796400000000,
        data: { appAppleId: 1234567890, bundleId: "com.braavolabs.app", bundleVersion: "1", environment: "Production", signedTransactionInfo: tx, signedRenewalInfo: renewal, status: 1 },
      }, leafDerBytes);
    };

    it.each([
      ["typical (leaf 1076 B)", 1076, false],
      ["upper (leaf 1300 B, long ids, offers, win-back list)", 1300, true],
      ["extreme (leaf 2000 B, long ids, offers, win-back list)", 2000, true],
    ] as const)("%s: reaches the verifier, and the cap keeps >= 2.3x headroom", async (name, leaf, long) => {
      expect(intermediateB64.length).toBeGreaterThan(1000);
      const payload = notification(leaf, long);
      console.info(`BRA-301 measured signedPayload (${name}): ${payload.length} characters`);
      expect(payload.length).toBeGreaterThan(17_000);
      expect(payload.length).toBeLessThan(30_000);
      expect(APPLE_SIGNED_PAYLOAD_MAX_CHARS / payload.length).toBeGreaterThanOrEqual(2.3);
      let seen = 0;
      m.mode.override = async (sp: string) => {
        seen = sp.length;
        throw new AppError(401, "Apple notification signature invalid: stand-in leaf");
      };
      const res = await post(payload);
      expect(res.status).toBe(200); // not 413: the gate let it through to the verifier
      expect(seen).toBe(payload.length);
    });
  });
});
