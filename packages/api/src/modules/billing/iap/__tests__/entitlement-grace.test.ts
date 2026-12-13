/**
 * BRA-327 — store grace period (payment retry window) is visible on the entitlement endpoint.
 *
 * While a store retries a failed renewal it extends the right to a later date (Apple: renewal info
 * `gracePeriodExpiresDate`; Google: the line item expiry while the state is IN_GRACE_PERIOD). The
 * subscriber keeps access until that date, the endpoint must say "in grace" and expose the end, and the
 * right must drop once that end passes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("jsonwebtoken", () => ({ default: { sign: vi.fn(() => "local-server-api-jwt") } }));
vi.mock("../../../../config/env", () => ({
  env: {
    APPLE_ISSUER_ID: "local-issuer",
    APPLE_KEY_ID: "local-key",
    APPLE_PRIVATE_KEY: "local-test-key",
    APPLE_BUNDLE_ID: "com.braavolabs.mobile",
    APPLE_SHARED_SECRET: "",
  },
}));
vi.mock("../../../../lib/logger", () => ({ logger: { error: vi.fn() } }));

import { verifyAppleReceipt, type VerifiedReceipt } from "../apple";
import {
  mapAppleNotify,
  mapAppleReverify,
  mapIapVerify,
  presentEntitlement,
} from "../../entitlement-mapping";
import {
  combineStreams,
  foldStream,
  resolveEntitlement,
  type EntitlementEvent,
  type StreamState,
} from "../../entitlement-reducer";

const PRODUCT = "com.braavolabs.individual.monthly";
const NOW = new Date("2026-10-01T00:00:00.000Z");
const LAPSED = new Date("2026-09-30T00:00:00.000Z");
const GRACE_END = new Date("2026-10-04T00:00:00.000Z");
const AFTER_GRACE = new Date("2026-10-05T00:00:00.000Z");
const FUTURE = new Date("2026-11-01T00:00:00.000Z");
const GOOGLE_ALIAS = `google:${"a".repeat(64)}`;

function jws(payload: object): string {
  return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.local-test-signature`;
}

function appleResponse(status: number, expiresAt: Date, renewal: object) {
  return {
    data: [{
      subscriptionGroupIdentifier: "local-group",
      lastTransactions: [{
        originalTransactionId: "local-original-transaction",
        status,
        signedTransactionInfo: jws({
          originalTransactionId: "local-original-transaction",
          productId: PRODUCT,
          originalPurchaseDate: new Date("2026-08-01T00:00:00Z").getTime(),
          purchaseDate: new Date("2026-09-01T00:00:00Z").getTime(),
          expiresDate: expiresAt.getTime(),
        }),
        signedRenewalInfo: jws({ autoRenewStatus: 1, ...renewal }),
      }],
    }],
  };
}

function stubApple(body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), {
    status: 200, headers: { "Content-Type": "application/json" },
  })));
}

function stateOf(event: ReturnType<typeof mapIapVerify>): StreamState {
  const state = foldStream([{ ...event, id: event.sourceEventId } as EntitlementEvent]);
  if (!state) throw new Error("no state");
  return state;
}

function resolveAt(state: StreamState, at: Date): string {
  return resolveEntitlement(combineStreams([state], at), at);
}

function googleGrace(expiresAt: Date): VerifiedReceipt {
  return {
    originalTransactionId: "google-root",
    status: "in_grace_period",
    startedAt: new Date("2026-08-01T00:00:00Z"),
    expiresAt,
    autoRenew: true,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Apple grace: the extended end is carried", () => {
  it("verifyAppleReceipt exposes gracePeriodExpiresAt from the renewal info", async () => {
    stubApple(appleResponse(4, LAPSED, { gracePeriodExpiresDate: GRACE_END.getTime() }));
    const receipt = await verifyAppleReceipt("local-transaction", PRODUCT);
    expect(receipt.status).toBe("in_grace_period");
    expect(receipt.gracePeriodExpiresAt).toEqual(GRACE_END);
  });

  it("every Apple event mapper uses the grace end, not the lapsed period end", async () => {
    stubApple(appleResponse(4, LAPSED, { gracePeriodExpiresDate: GRACE_END.getTime() }));
    const receipt = await verifyAppleReceipt("local-transaction", PRODUCT);
    const note = { notificationUUID: "n-1", signedDate: NOW, productId: PRODUCT };
    for (const event of [
      mapIapVerify("apple", receipt, "INDIVIDUAL"),
      mapAppleNotify(note, receipt, "INDIVIDUAL"),
      mapAppleReverify(receipt, "INDIVIDUAL", NOW),
    ]) {
      expect(event).toMatchObject({ type: "grace", planTier: "INDIVIDUAL", expiresAt: GRACE_END });
    }
  });

  it("a subscriber in Apple grace keeps the right until the grace end, then drops", async () => {
    stubApple(appleResponse(4, LAPSED, { gracePeriodExpiresDate: GRACE_END.getTime() }));
    const receipt = await verifyAppleReceipt("local-transaction", PRODUCT);
    const state = stateOf(mapIapVerify("apple", receipt, "INDIVIDUAL"));
    expect(resolveAt(state, NOW)).toBe("INDIVIDUAL");
    expect(resolveAt(state, AFTER_GRACE)).toBe("MANUAL_REVIEW");
  });

  it("an active Apple subscription is unchanged and carries no grace end", async () => {
    stubApple(appleResponse(1, FUTURE, { gracePeriodExpiresDate: GRACE_END.getTime() }));
    const receipt = await verifyAppleReceipt("local-transaction", PRODUCT);
    expect(receipt.status).toBe("active");
    expect(receipt.gracePeriodExpiresAt).toBeUndefined();
    const event = mapIapVerify("apple", receipt, "INDIVIDUAL");
    expect(event).toMatchObject({ type: "purchase", expiresAt: FUTURE });
    expect(resolveAt(stateOf(event), NOW)).toBe("INDIVIDUAL");
  });
});

describe("Google grace: the extended expiry is the grace end", () => {
  it("keeps the right during grace and drops after the extended expiry", () => {
    const event = mapIapVerify("google", googleGrace(GRACE_END), "INDIVIDUAL", GOOGLE_ALIAS);
    expect(event).toMatchObject({ type: "grace", expiresAt: GRACE_END });
    const state = stateOf(event);
    expect(resolveAt(state, NOW)).toBe("INDIVIDUAL");
    expect(resolveAt(state, AFTER_GRACE)).toBe("MANUAL_REVIEW");
  });
});

describe("Stripe grace is still event-driven (not wall-clock gated)", () => {
  it("a past_due stream stays granting although its period end is in the past", () => {
    const state = foldStream([
      { id: "e1", source: "stripe", streamId: "sub_1", type: "renewal", sourceTimestamp: LAPSED, planTier: "INDIVIDUAL", expiresAt: LAPSED, autoRenew: true },
      { id: "e2", source: "stripe", streamId: "sub_1", type: "grace", sourceTimestamp: NOW, planTier: null, expiresAt: LAPSED, autoRenew: true },
    ])!;
    expect(resolveAt(state, AFTER_GRACE)).toBe("INDIVIDUAL");
  });
});

describe("presentEntitlement (GET /entitlement fields)", () => {
  it("reports in_grace_period and the grace end while in grace", () => {
    const state = stateOf(mapIapVerify("apple", { ...googleGrace(GRACE_END), originalTransactionId: "apple-root" }, "INDIVIDUAL"));
    expect(presentEntitlement(state)).toEqual({ status: "in_grace_period", gracePeriodExpiresAt: GRACE_END });
  });

  it("reports active with no grace end for an active stream", () => {
    const state = stateOf(mapIapVerify("apple", {
      originalTransactionId: "apple-root",
      status: "active",
      startedAt: LAPSED,
      expiresAt: FUTURE,
      autoRenew: true,
    }, "INDIVIDUAL"));
    expect(presentEntitlement(state)).toEqual({ status: "active", gracePeriodExpiresAt: null });
  });

  it("reports inactive when no stream governs the entitlement", () => {
    expect(presentEntitlement(null)).toEqual({ status: "inactive", gracePeriodExpiresAt: null });
  });
});
