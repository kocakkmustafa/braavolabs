import { beforeEach, describe, expect, it, vi } from "vitest";

// BRA-303: signedDate freshness and the TEST notification, at the parser (after the signature is verified).
const NOW = new Date("2026-12-01T12:00:00Z");
const HOUR = 3_600_000;

const state = vi.hoisted(() => ({
  jws: {} as Record<string, Record<string, unknown>>,
  env: {
    APPLE_BUNDLE_ID: "com.example.app",
    APPLE_ASN_ACCEPTED_ENVIRONMENTS: undefined as string | undefined,
    APPLE_NOTIFY_MAX_AGE_HOURS: 168 as number | undefined,
  },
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

function setup(signedDate: number | undefined, extra: Record<string, unknown> = {}) {
  state.jws = {
    outer: {
      notificationType: "DID_RENEW",
      notificationUUID: "uuid-1",
      ...(signedDate === undefined ? {} : { signedDate }),
      data: { bundleId: "com.example.app", environment: "Production", signedTransactionInfo: "tx" },
      ...extra,
    },
    tx: {
      originalTransactionId: "otx-1",
      productId: "com.example.product",
      bundleId: "com.example.app",
      environment: "Production",
      expiresDate: NOW.getTime() + 30 * 24 * HOUR,
    },
  };
}

const parse = () => parseAppleNotification("outer", { now: NOW } as never);

async function refusal(): Promise<AppleNotificationScopeError> {
  try {
    await parse();
  } catch (e) {
    if (e instanceof AppleNotificationScopeError) return e;
    throw e;
  }
  throw new Error("expected AppleNotificationScopeError");
}

describe("signedDate freshness (BRA-303)", () => {
  beforeEach(() => {
    state.env.APPLE_NOTIFY_MAX_AGE_HOURS = 168;
  });

  it("exactly at the window edge is accepted, one millisecond older is APPLE_NOTIFICATION_STALE (not retryable)", async () => {
    setup(NOW.getTime() - 168 * HOUR);
    await expect(parse()).resolves.toMatchObject({ notificationUUID: "uuid-1" });
    setup(NOW.getTime() - 168 * HOUR - 1);
    expect(await refusal()).toMatchObject({ code: "APPLE_NOTIFICATION_STALE", retryable: false });
  });

  it("a 72 hour old retry (Apple's retry spread) is accepted with the default window", async () => {
    setup(NOW.getTime() - 72 * HOUR);
    await expect(parse()).resolves.toMatchObject({ notificationUUID: "uuid-1" });
  });

  it("the window follows APPLE_NOTIFY_MAX_AGE_HOURS", async () => {
    state.env.APPLE_NOTIFY_MAX_AGE_HOURS = 1;
    setup(NOW.getTime() - HOUR);
    await expect(parse()).resolves.toBeDefined();
    setup(NOW.getTime() - HOUR - 1);
    expect((await refusal()).code).toBe("APPLE_NOTIFICATION_STALE");
  });

  it("up to 5 minutes ahead of our clock is accepted, beyond it is APPLE_NOTIFICATION_FROM_FUTURE", async () => {
    setup(NOW.getTime() + 5 * 60_000);
    await expect(parse()).resolves.toBeDefined();
    setup(NOW.getTime() + 5 * 60_000 + 1);
    expect(await refusal()).toMatchObject({ code: "APPLE_NOTIFICATION_FROM_FUTURE", retryable: false });
  });

  it("no signedDate: today's behaviour (accepted, dated now)", async () => {
    setup(undefined);
    await expect(parse()).resolves.toMatchObject({ notificationUUID: "uuid-1" });
  });

  it("a signature failure still wins over freshness (checked first)", async () => {
    setup(NOW.getTime() - 1000 * HOUR);
    state.jws = { outer: state.jws.outer! }; // the nested transaction does not verify
    await expect(parse()).rejects.toThrow("unknown test token");
  });
});

describe("TEST notification at the parser (BRA-303)", () => {
  beforeEach(() => {
    state.env.APPLE_NOTIFY_MAX_AGE_HOURS = 168;
  });

  it("a signed TEST without a transaction is returned as a note, not refused for the missing transaction", async () => {
    state.jws = { outer: { notificationType: "TEST", notificationUUID: "uuid-test", signedDate: NOW.getTime() } };
    await expect(parse()).resolves.toMatchObject({ notificationType: "TEST", notificationUUID: "uuid-test" });
  });

  it("a stale TEST is refused like any other stale notification", async () => {
    state.jws = { outer: { notificationType: "TEST", notificationUUID: "uuid-test", signedDate: NOW.getTime() - 200 * HOUR } };
    expect((await refusal()).code).toBe("APPLE_NOTIFICATION_STALE");
  });

  it("a non-TEST notification without a transaction is still refused (unchanged)", async () => {
    state.jws = { outer: { notificationType: "DID_RENEW", notificationUUID: "u", signedDate: NOW.getTime(), data: {} } };
    await expect(parse()).rejects.toMatchObject({ statusCode: 400 });
  });
});
