import { beforeEach, describe, expect, it, vi } from "vitest";

// BRA-300 wiring: parseAppleNotification must run the scope check on the VERIFIED payloads (outer data and the
// inner signed transaction) with the configured bundle id / accepted environments.
const state = vi.hoisted(() => ({
  jws: {} as Record<string, Record<string, unknown>>,
  env: { APPLE_BUNDLE_ID: "com.example.app", APPLE_ASN_ACCEPTED_ENVIRONMENTS: undefined as string | undefined, APPLE_APP_APPLE_ID: undefined as string | undefined },
}));

vi.mock("../jws", () => ({
  JwsVerificationError: class JwsVerificationError extends Error {},
  verifyAppleJws: vi.fn(async (token: string) => {
    const v = state.jws[token];
    if (!v) throw new Error("unknown test token");
    return v;
  }),
}));
vi.mock("../../../../config/env", () => ({ env: state.env }));
vi.mock("../../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseAppleNotification } from "../apple";
import { AppleNotificationScopeError } from "../apple-scope";

function setup(over: { data?: Record<string, unknown>; tx?: Record<string, unknown> } = {}) {
  state.jws = {
    outer: {
      notificationType: "DID_RENEW",
      notificationUUID: "uuid-1",
      signedDate: 1_780_000_000_000,
      data: { bundleId: "com.example.app", environment: "Production", signedTransactionInfo: "tx", ...(over.data ?? {}) },
    },
    tx: {
      originalTransactionId: "otx-1",
      productId: "com.example.product",
      bundleId: "com.example.app",
      environment: "Production",
      expiresDate: 1_790_000_000_000,
      ...(over.tx ?? {}),
    },
  };
}

async function refusal(): Promise<AppleNotificationScopeError> {
  try {
    await parseAppleNotification("outer");
  } catch (e) {
    if (e instanceof AppleNotificationScopeError) return e;
    throw e;
  }
  throw new Error("expected AppleNotificationScopeError");
}

describe("parseAppleNotification scope check (BRA-300)", () => {
  beforeEach(() => {
    state.env.APPLE_BUNDLE_ID = "com.example.app";
    state.env.APPLE_ASN_ACCEPTED_ENVIRONMENTS = undefined;
  });

  it("accepts our bundle id in Production", async () => {
    setup();
    await expect(parseAppleNotification("outer")).resolves.toMatchObject({ notificationUUID: "uuid-1", originalTransactionId: "otx-1" });
  });

  it("refuses another app's notification (outer or inner bundle id) even though both parts are validly signed", async () => {
    setup({ data: { bundleId: "com.other.app" } });
    expect((await refusal()).code).toBe("APPLE_BUNDLE_MISMATCH");
    setup({ tx: { bundleId: "com.other.app" } });
    expect((await refusal()).code).toBe("APPLE_BUNDLE_MISMATCH");
  });

  it("an unset APPLE_BUNDLE_ID is retryable, not a verdict", async () => {
    state.env.APPLE_BUNDLE_ID = undefined as unknown as string;
    setup();
    const e = await refusal();
    expect(e).toMatchObject({ code: "APPLE_BUNDLE_NOT_CONFIGURED", retryable: true });
  });

  it("Sandbox is accepted by default (marked elsewhere) and refused when only Production is configured", async () => {
    setup({ data: { environment: "Sandbox" }, tx: { environment: "Sandbox" } });
    await expect(parseAppleNotification("outer")).resolves.toMatchObject({ notificationUUID: "uuid-1" });
    state.env.APPLE_ASN_ACCEPTED_ENVIRONMENTS = "Production";
    expect((await refusal()).code).toBe("APPLE_ENVIRONMENT_NOT_ACCEPTED");
  });

  it("refuses when the outer and the inner environment disagree", async () => {
    setup({ data: { environment: "Production" }, tx: { environment: "Sandbox" } });
    expect((await refusal()).code).toBe("APPLE_ENVIRONMENT_NOT_ACCEPTED");
  });

  it("the refusal carries the environment label of the verified payload (BRA-538)", async () => {
    setup({ data: { bundleId: "com.other.app" } });
    expect((await refusal()).environment).toBe("Production");
    setup({ data: { bundleId: "com.other.app", environment: "Sandbox" }, tx: { environment: "Sandbox" } });
    expect((await refusal()).environment).toBe("Sandbox");
    // either part saying Production wins, so a disagreement cannot hide a Production event
    setup({ data: { environment: "Sandbox" }, tx: { environment: "Production" } });
    expect((await refusal()).environment).toBe("Production");
    // an unknown value is reduced to the fixed label, never echoed
    setup({ data: { environment: "weird-value" }, tx: { environment: "weird-value" } });
    const e = await refusal();
    expect(e.environment).toBe("unknown");
    expect(JSON.stringify(e)).not.toContain("weird-value");
  });

  describe("appAppleId (BRA-303)", () => {
    beforeEach(() => {
      state.env.APPLE_APP_APPLE_ID = undefined;
    });

    it("unset: no check, whatever the notification carries (today's behaviour)", async () => {
      setup({ data: { appAppleId: 999 } });
      await expect(parseAppleNotification("outer")).resolves.toMatchObject({ notificationUUID: "uuid-1" });
      setup();
      await expect(parseAppleNotification("outer")).resolves.toMatchObject({ notificationUUID: "uuid-1" });
    });

    it("set and equal (number or string in the payload): accepted", async () => {
      state.env.APPLE_APP_APPLE_ID = "1234567890";
      setup({ data: { appAppleId: 1234567890 } });
      await expect(parseAppleNotification("outer")).resolves.toMatchObject({ notificationUUID: "uuid-1" });
      setup({ data: { appAppleId: "1234567890" } });
      await expect(parseAppleNotification("outer")).resolves.toMatchObject({ notificationUUID: "uuid-1" });
    });

    it("set and different in Production: APPLE_APP_ID_MISMATCH, not retryable", async () => {
      state.env.APPLE_APP_APPLE_ID = "1234567890";
      setup({ data: { appAppleId: 42 } });
      expect(await refusal()).toMatchObject({ code: "APPLE_APP_ID_MISMATCH", retryable: false });
    });

    it("set and missing in Production: APPLE_APP_ID_MISSING", async () => {
      state.env.APPLE_APP_APPLE_ID = "1234567890";
      setup();
      expect(await refusal()).toMatchObject({ code: "APPLE_APP_ID_MISSING", retryable: false });
    });

    it("set and missing in Sandbox: accepted (Apple does not send it there)", async () => {
      state.env.APPLE_APP_APPLE_ID = "1234567890";
      setup({ data: { environment: "Sandbox" }, tx: { environment: "Sandbox" } });
      await expect(parseAppleNotification("outer")).resolves.toMatchObject({ notificationUUID: "uuid-1" });
    });
  });
});
