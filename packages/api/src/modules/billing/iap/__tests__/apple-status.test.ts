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

import { verifyAppleReceipt } from "../apple";
import { mapAppleNotify, mapIapVerify } from "../../entitlement-mapping";
import { combineStreams, foldStream, resolveEntitlement, type EntitlementEvent } from "../../entitlement-reducer";

const PRODUCT = "com.braavolabs.individual.monthly";
const NOW = new Date("2026-10-01T00:00:00.000Z");
const EXPIRED = new Date("2026-09-30T00:00:00.000Z");
const FUTURE = new Date("2026-11-01T00:00:00.000Z");

function jws(payload: object): string {
  return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.local-test-signature`;
}

function serverResponse(status: number, expiresAt: Date) {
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
        // BRA-327: in grace Apple sends the extended end; the transaction expiry stays the lapsed period end.
        signedRenewalInfo: jws({ autoRenewStatus: 1, gracePeriodExpiresDate: new Date("2026-10-04T00:00:00Z").getTime() }),
      }],
    }],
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

describe("Apple Server API status → receipt → ledger entitlement", () => {
  it.each([
    [1, FUTURE, "active", "INDIVIDUAL"],
    [2, EXPIRED, "expired", "MANUAL_REVIEW"],
    [3, EXPIRED, "expired", "MANUAL_REVIEW"],
    [4, EXPIRED, "in_grace_period", "INDIVIDUAL"],
    [5, FUTURE, "revoked", "MANUAL_REVIEW"],
  ] as const)("maps Apple status %i through receipt verification and both event mappers", async (code, expiresAt, expectedStatus, expectedPlan) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(serverResponse(code, expiresAt)), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const receipt = await verifyAppleReceipt("local-transaction", PRODUCT);
    expect(receipt.status).toBe(expectedStatus);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.storekit.itunes.apple.com/inApps/v1/subscriptions/local-transaction",
      { method: "GET", headers: { Authorization: "Bearer local-server-api-jwt" } },
    );

    const events = [
      mapIapVerify("apple", receipt, "INDIVIDUAL"),
      mapAppleNotify({ notificationUUID: "local-notification", signedDate: NOW, productId: PRODUCT }, receipt, "INDIVIDUAL"),
    ];
    for (const event of events) {
      const state = foldStream([{ ...event, id: event.sourceEventId } as EntitlementEvent]);
      const winner = combineStreams(state ? [state] : [], NOW);
      expect(resolveEntitlement(winner, NOW)).toBe(expectedPlan);
      if (code === 3) expect(event).toMatchObject({ type: "revoke", planTier: null, expiresAt: null, autoRenew: false });
      if (code === 4) expect(event).toMatchObject({ type: "grace", planTier: "INDIVIDUAL", expiresAt: new Date("2026-10-04T00:00:00Z") });
    }
  });
});

// BRA-253: the store environment is read from the signed transaction, else from the base that answered.
describe("Apple Server API: store environment", () => {
  function withEnvironment(environment: unknown) {
    const body = serverResponse(1, FUTURE);
    const tx = body.data[0]!.lastTransactions[0]!;
    const payload = JSON.parse(Buffer.from(tx.signedTransactionInfo.split(".")[1]!, "base64url").toString());
    if (environment !== undefined) payload.environment = environment;
    tx.signedTransactionInfo = jws(payload);
    return body;
  }
  const ok = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

  it.each([
    ["Production", "production"],
    ["Sandbox", "sandbox"],
    ["Xcode", "sandbox"],
    ["LocalTesting", "sandbox"],
    ["Foo", "other"],
  ] as const)("transaction environment %s -> %s", async (raw, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => ok(withEnvironment(raw))));
    expect((await verifyAppleReceipt("local-transaction", PRODUCT)).storeEnvironment).toBe(expected);
  });

  it("no environment in the payload: production base answered -> production", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok(withEnvironment(undefined))));
    expect((await verifyAppleReceipt("local-transaction", PRODUCT)).storeEnvironment).toBe("production");
  });

  it("no environment in the payload and production said 404: the sandbox base answered -> sandbox", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith("https://api.storekit-sandbox.") ? ok(withEnvironment(undefined)) : new Response("", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const receipt = await verifyAppleReceipt("local-transaction", PRODUCT);
    expect(receipt.storeEnvironment).toBe("sandbox");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("the payload wins when it disagrees with the base that answered", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith("https://api.storekit-sandbox.") ? ok(withEnvironment("Production")) : new Response("", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await verifyAppleReceipt("local-transaction", PRODUCT)).storeEnvironment).toBe("production");
  });

  it("a sandbox purchase still grants the plan (decision b) and carries the environment on both events", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok(withEnvironment("Sandbox"))));
    const receipt = await verifyAppleReceipt("local-transaction", PRODUCT);
    const events = [
      mapIapVerify("apple", receipt, "INDIVIDUAL"),
      mapAppleNotify({ notificationUUID: "local-notification", signedDate: NOW, productId: PRODUCT }, receipt, "INDIVIDUAL"),
    ];
    for (const event of events) {
      expect(event.storeEnvironment).toBe("sandbox");
      const state = foldStream([{ ...event, id: event.sourceEventId } as EntitlementEvent]);
      expect(resolveEntitlement(combineStreams(state ? [state] : [], NOW), NOW)).toBe("INDIVIDUAL");
    }
  });

  it("a customer with two subscription groups: the one that was asked for counts, wherever it stands in the answer", async () => {
    const other = serverResponse(2, EXPIRED).data[0]!;
    other.lastTransactions[0] = { ...other.lastTransactions[0]!, originalTransactionId: "other-chain",
      signedTransactionInfo: jws({ originalTransactionId: "other-chain", productId: "com.braavolabs.other.monthly", originalPurchaseDate: 0, expiresDate: EXPIRED.getTime() }) };
    const asked = serverResponse(1, FUTURE).data[0]!;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [other, asked] }), { status: 200 })));
    for (const receipt of ["local-original-transaction", "a-later-renewal"]) {
      await expect(verifyAppleReceipt(receipt, PRODUCT)).resolves.toMatchObject({ originalTransactionId: "local-original-transaction", status: "active" });
    }
    await expect(verifyAppleReceipt("other-chain", PRODUCT)).rejects.toMatchObject({ statusCode: 400 });
  });
});
