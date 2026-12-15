import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * BRA-303: source address check and TEST notification on the Apple notify route, on both the reliable path and
 * the flag-off legacy path. The parser, the Apple API and the ledger are recorders; only the route logic is real.
 */
const m = vi.hoisted(() => ({
  prisma: {} as Record<string, unknown>,
  verifyAppleJws: vi.fn(),
  parseAppleNotification: vi.fn(),
  verifyAppleReceipt: vi.fn(),
  processIapDelivery: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  appleScopeRefusedCounter: { add: vi.fn() },
  appleNotifyRejectedCounter: { add: vi.fn() },
  ip: { value: "17.253.0.1" as string | undefined },
  env: {
    NODE_ENV: "test",
    IAP_DELIVERY_RELIABILITY_ENABLED: true,
    IAP_DELIVERY_MAX_ATTEMPTS: 3,
    GOOGLE_PLAY_PACKAGE_NAME: "com.braavolabs.app",
  } as Record<string, unknown>,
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
vi.mock("../jws", async (importOriginal) => ({
  ...await importOriginal<typeof import("../jws")>(),
  verifyAppleJws: m.verifyAppleJws,
}));
vi.mock("../apple", () => ({
  parseAppleNotification: m.parseAppleNotification,
  verifyAppleReceipt: m.verifyAppleReceipt,
}));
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
  iapCredentialReference: () => "apple:ref000000000",
  resolveIapProductPlan: () => "INDIVIDUAL",
  mapIapVerify: vi.fn(),
  mapAppleNotify: vi.fn(),
  mapGoogleNotify: vi.fn(),
}));
vi.mock("../delivery-ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../delivery-ledger")>();
  return { ...actual, processIapDelivery: m.processIapDelivery };
});

import { AppleNotificationScopeError } from "../apple-scope";

const b64u = (v: string) => Buffer.from(v).toString("base64url");
const JWS = `${b64u("header")}.${b64u("{}")}.${"A".repeat(86)}`;

const goodNote = {
  notificationUUID: "uuid-1",
  originalTransactionId: "otx-1",
  productId: "p",
  notificationType: "DID_RENEW",
  signedDate: new Date(),
  expiresAt: new Date(),
  status: "active",
  autoRenew: true,
};

describe("Apple notify route hardening (BRA-303)", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const { iapRouter } = await import("../router");
    const app = express();
    app.use(express.json());
    // req.ip is what Express computes from trust proxy; the tests set it directly.
    app.use((req, _res, next) => {
      Object.defineProperty(req, "ip", { value: m.ip.value, configurable: true });
      next();
    });
    app.use("/api/v1/billing/iap", iapRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => {
    vi.clearAllMocks();
    m.env.IAP_DELIVERY_RELIABILITY_ENABLED = true;
    delete m.env.APPLE_NOTIFY_SOURCE_IP_MODE;
    m.ip.value = "17.253.0.1";
    m.parseAppleNotification.mockResolvedValue(goodNote);
    m.processIapDelivery.mockResolvedValue({ httpStatus: 200, disposition: "processed" });
  });

  async function post() {
    const response = await fetch(`${baseUrl}/api/v1/billing/iap/apple/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signedPayload: JWS }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  const loggedText = () => JSON.stringify([...m.logger.warn.mock.calls, ...m.logger.error.mock.calls, ...m.appleNotifyRejectedCounter.add.mock.calls]);

  describe("source address", () => {
    it("mode unset (default off): any address passes, nothing is logged for it", async () => {
      m.ip.value = "203.0.113.9";
      expect((await post()).status).toBe(200);
      expect(m.parseAppleNotification).toHaveBeenCalledTimes(1);
      expect(loggedText()).not.toContain("outside_range");
    });

    it("mode off explicitly behaves like unset", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "off";
      m.ip.value = "203.0.113.9";
      expect((await post()).status).toBe(200);
      expect(m.parseAppleNotification).toHaveBeenCalledTimes(1);
    });

    it("log: an address inside 17.0.0.0/8 (IPv4 and IPv4-mapped IPv6) passes silently", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "log";
      for (const ip of ["17.253.0.1", "::ffff:17.142.160.59"]) {
        m.ip.value = ip;
        expect((await post()).status).toBe(200);
      }
      expect(loggedText()).not.toContain("outside_range");
      expect(m.parseAppleNotification).toHaveBeenCalledTimes(2);
    });

    it("log: an address outside warns and counts, the request is still processed, the raw address is never logged", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "log";
      m.ip.value = "203.0.113.9";
      const r = await post();
      expect(r.status).toBe(200);
      expect(m.parseAppleNotification).toHaveBeenCalledTimes(1);
      expect(m.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "apple", code: "APPLE_SOURCE_IP_OUTSIDE_RANGE", mode: "log" }),
        expect.any(String),
      );
      // log mode does not reject: it must not be counted under the "rejected" reason
      expect(m.appleNotifyRejectedCounter.add).toHaveBeenCalledWith(1, { reason: "source_ip_logged" });
      expect(m.appleNotifyRejectedCounter.add).not.toHaveBeenCalledWith(1, { reason: "source_ip_outside_range" });
      expect(loggedText()).not.toContain("203.0.113.9");
    });

    it("log: an IPv6 (non-mapped) address is outside", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "log";
      m.ip.value = "2001:db8::1";
      expect((await post()).status).toBe(200);
      expect(loggedText()).toContain("APPLE_SOURCE_IP_OUTSIDE_RANGE");
      expect(loggedText()).not.toContain("2001:db8");
    });

    it("log: an undefined req.ip warns and processing continues", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "log";
      m.ip.value = undefined;
      expect((await post()).status).toBe(200);
      expect(loggedText()).toContain("APPLE_SOURCE_IP_OUTSIDE_RANGE");
      expect(m.parseAppleNotification).toHaveBeenCalledTimes(1);
    });

    it("enforce: inside passes (IPv4 and IPv4-mapped IPv6)", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "enforce";
      for (const ip of ["17.0.0.1", "17.255.255.255", "::ffff:17.1.2.3"]) {
        m.ip.value = ip;
        expect((await post()).status).toBe(200);
      }
      expect(m.parseAppleNotification).toHaveBeenCalledTimes(3);
    });

    it("enforce: outside (incl. look-alikes) answers 403 before any signature work and writes no ledger row", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "enforce";
      for (const ip of ["203.0.113.9", "16.255.255.255", "18.0.0.1", "117.1.2.3", "170.1.2.3", "::ffff:203.0.113.9", "::1", "17.1.2", "17.1.2.3.4", "17.1.2.999"]) {
        m.ip.value = ip;
        const r = await post();
        expect({ ip, status: r.status }).toEqual({ ip, status: 403 });
        expect(r.body).toMatchObject({ ok: false });
      }
      expect(m.parseAppleNotification).not.toHaveBeenCalled();
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.verifyAppleReceipt).not.toHaveBeenCalled();
      expect(m.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ code: "APPLE_SOURCE_IP_OUTSIDE_RANGE", mode: "enforce" }),
        expect.any(String),
      );
      expect(loggedText()).not.toContain("203.0.113.9");
    });

    it("enforce: an undefined req.ip answers 403", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "enforce";
      m.ip.value = undefined;
      expect((await post()).status).toBe(403);
      expect(m.parseAppleNotification).not.toHaveBeenCalled();
      expect(m.processIapDelivery).not.toHaveBeenCalled();
    });

    it("enforce applies to the flag-off legacy route too", async () => {
      m.env.IAP_DELIVERY_RELIABILITY_ENABLED = false;
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "enforce";
      m.ip.value = "203.0.113.9";
      expect((await post()).status).toBe(403);
      expect(m.parseAppleNotification).not.toHaveBeenCalled();
    });

    it("forwarding headers are never read: a spoofed header cannot change the verdict", async () => {
      m.env.APPLE_NOTIFY_SOURCE_IP_MODE = "enforce";
      m.ip.value = "203.0.113.9";
      const response = await fetch(`${baseUrl}/api/v1/billing/iap/apple/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "17.1.1.1", "CF-Connecting-IP": "17.1.1.1" },
        body: JSON.stringify({ signedPayload: JWS }),
      });
      expect(response.status).toBe(403);
    });
  });

  describe("future-dated notification (retryable, never poisoned)", () => {
    it("reliable path: 503 every time, past N too, no ledger row", async () => {
      m.parseAppleNotification.mockRejectedValue(new AppleNotificationScopeError("APPLE_NOTIFICATION_FROM_FUTURE", true));
      for (let i = 0; i < 5; i += 1) expect((await post()).status).toBe(503);
      expect(m.processIapDelivery).not.toHaveBeenCalled();
      expect(m.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ code: "APPLE_NOTIFICATION_FROM_FUTURE", mode: "reliable" }),
        expect.any(String),
      );
      expect(m.appleScopeRefusedCounter.add).toHaveBeenCalledWith(1, { code: "APPLE_NOTIFICATION_FROM_FUTURE", mode: "reliable" });
    });

    it("legacy path: 503, no ledger row", async () => {
      m.env.IAP_DELIVERY_RELIABILITY_ENABLED = false;
      m.parseAppleNotification.mockRejectedValue(new AppleNotificationScopeError("APPLE_NOTIFICATION_FROM_FUTURE", true));
      expect((await post()).status).toBe(503);
      expect(m.processIapDelivery).not.toHaveBeenCalled();
    });

    it("a stale notification stays a permanent signed refusal (poison row, 200)", async () => {
      m.parseAppleNotification.mockRejectedValue(new AppleNotificationScopeError("APPLE_NOTIFICATION_STALE"));
      expect((await post()).status).toBe(200);
      expect(m.processIapDelivery).toHaveBeenCalledTimes(1);
    });
  });

  describe("app id refusals (Production only) are logged at error level", () => {
    it.each(["APPLE_APP_ID_MISMATCH", "APPLE_APP_ID_MISSING"] as const)("%s", async (code) => {
      m.parseAppleNotification.mockRejectedValue(new AppleNotificationScopeError(code, false, "Production"));
      await post();
      expect(m.logger.error).toHaveBeenCalledWith(expect.objectContaining({ code }), expect.any(String));
    });
  });

  // Exercise the real parser and both HTTP paths with the production Compose
  // default. Only the signature boundary supplies synthetic signed contents.
  describe("Production-only Apple renewals (BRA-538)", () => {
    for (const reliable of [true, false]) {
      const mode = reliable ? "reliable" : "legacy";
      it.each(["Sandbox", "Xcode", "LocalTesting"])(`${mode}: rejects %s before receipt lookup`, async (environment) => {
        const apple = await vi.importActual<typeof import("../apple")>("../apple");
        const bundleId = "com.example.app";
        m.env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable;
        m.env.APPLE_BUNDLE_ID = bundleId;
        m.env.APPLE_ASN_ACCEPTED_ENVIRONMENTS = "Production";
        m.verifyAppleJws.mockResolvedValueOnce({
          notificationType: "DID_RENEW",
          notificationUUID: goodNote.notificationUUID,
          signedDate: Date.now(),
          data: { bundleId, environment, signedTransactionInfo: "tx" },
        }).mockResolvedValueOnce({ bundleId, environment, originalTransactionId: "otx-1", productId: "p" });
        m.parseAppleNotification.mockImplementationOnce(apple.parseAppleNotification);
        try {
          expect(await post()).toMatchObject({
            status: 200,
            body: { ok: false, reason: "apple_environment_not_accepted" },
          });
          expect(m.verifyAppleJws).toHaveBeenCalledTimes(2);
          expect(m.processIapDelivery).toHaveBeenCalledTimes(1);
          expect(m.processIapDelivery.mock.calls[0][0].deliveryId).toMatch(/^poison:/);
          expect(m.verifyAppleReceipt).not.toHaveBeenCalled();
        } finally {
          delete m.env.APPLE_BUNDLE_ID;
          delete m.env.APPLE_ASN_ACCEPTED_ENVIRONMENTS;
          m.verifyAppleJws.mockReset();
        }
      });
    }
  });

  // BRA-538: the level of a scope refusal follows the environment of the verified payload.
  describe("scope refusal log level by environment (BRA-538)", () => {
    const refusalFields = (fn: { mock: { calls: unknown[][] } }) =>
      fn.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((f) => f.event === "iap.apple.scope_refused");

    for (const reliable of [true, false]) {
      const path = reliable ? "reliable path" : "legacy path";

      it(`${path}: Production is logged at error level`, async () => {
        m.env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable;
        m.parseAppleNotification.mockRejectedValue(new AppleNotificationScopeError("APPLE_BUNDLE_MISMATCH", false, "Production"));
        await post();
        expect(refusalFields(m.logger.error)).toHaveLength(1);
        expect(refusalFields(m.logger.error)[0]).toMatchObject({ code: "APPLE_BUNDLE_MISMATCH", environment: "Production" });
        expect(refusalFields(m.logger.warn)).toHaveLength(0);
      });

      it(`${path}: Sandbox is logged at warn level, even for a bundle mismatch`, async () => {
        m.env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable;
        m.parseAppleNotification.mockRejectedValue(new AppleNotificationScopeError("APPLE_BUNDLE_MISMATCH", false, "Sandbox"));
        await post();
        expect(refusalFields(m.logger.warn)).toHaveLength(1);
        expect(refusalFields(m.logger.warn)[0]).toMatchObject({ code: "APPLE_BUNDLE_MISMATCH", environment: "Sandbox" });
        expect(refusalFields(m.logger.error)).toHaveLength(0);
      });

      it(`${path}: a missing environment is warn with the label "unknown"`, async () => {
        m.env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable;
        m.parseAppleNotification.mockRejectedValue(new AppleNotificationScopeError("APPLE_ENVIRONMENT_NOT_ACCEPTED"));
        await post();
        expect(refusalFields(m.logger.warn)[0]).toMatchObject({ environment: "unknown" });
        expect(refusalFields(m.logger.error)).toHaveLength(0);
      });

      it(`${path}: a raw environment value is never logged, only "unknown"`, async () => {
        m.env.IAP_DELIVERY_RELIABILITY_ENABLED = reliable;
        m.parseAppleNotification.mockRejectedValue(
          new AppleNotificationScopeError("APPLE_ENVIRONMENT_NOT_ACCEPTED", false, "secret-env-value-123"),
        );
        await post();
        expect(refusalFields(m.logger.warn)[0]).toMatchObject({ environment: "unknown" });
        expect(loggedText()).not.toContain("secret-env-value-123");
      });
    }
  });

  describe("TEST notification", () => {
    const testNote = { ...goodNote, notificationType: "TEST", notificationUUID: "uuid-test", originalTransactionId: "", productId: "" };

    it("reliable path: ledger SUCCEEDED, no Apple call, no business work, 200", async () => {
      m.parseAppleNotification.mockResolvedValue(testNote);
      m.processIapDelivery.mockImplementation(async (_d: unknown, work: () => Promise<void>) => {
        await work();
        return { httpStatus: 200, disposition: "processed" };
      });
      const r = await post();
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true });
      expect(m.processIapDelivery).toHaveBeenCalledTimes(1);
      expect(m.processIapDelivery.mock.calls[0]![0]).toMatchObject({ provider: "apple", deliveryId: "uuid-test" });
      expect(m.verifyAppleReceipt).not.toHaveBeenCalled();
      expect(Object.keys(m.prisma)).toEqual([]);
    });

    it("legacy path: 200, no Apple call, no business work", async () => {
      m.env.IAP_DELIVERY_RELIABILITY_ENABLED = false;
      m.parseAppleNotification.mockResolvedValue(testNote);
      const r = await post();
      expect(r.status).toBe(200);
      expect(m.verifyAppleReceipt).not.toHaveBeenCalled();
      expect(m.processIapDelivery).not.toHaveBeenCalled();
    });

    it("a non-TEST type still goes through the normal work", async () => {
      m.processIapDelivery.mockImplementation(async () => ({ httpStatus: 200, disposition: "processed" }));
      await post();
      const work = m.processIapDelivery.mock.calls[0]![1] as () => Promise<void>;
      m.verifyAppleReceipt.mockRejectedValue(new Error("reached"));
      await expect(work()).rejects.toBeDefined();
      expect(m.verifyAppleReceipt).toHaveBeenCalled();
    });
  });
});
