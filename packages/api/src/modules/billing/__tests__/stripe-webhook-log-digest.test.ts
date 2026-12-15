import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

const m = vi.hoisted(() => ({
  event: { current: undefined as unknown },
  tenantFindFirst: vi.fn(),
  tenantUpdate: vi.fn(),
  activityLogCreate: vi.fn(),
  webhookCreate: vi.fn(),
  webhookUpdate: vi.fn(),
  recordEntitlementEvent: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../../lib/db", () => ({
  prisma: {
    tenant: { findFirst: m.tenantFindFirst, update: m.tenantUpdate },
    activityLog: { create: m.activityLogCreate },
    stripeWebhookEvent: { createMany: m.webhookCreate, updateMany: m.webhookUpdate, findUnique: vi.fn() },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: m.logger }));
vi.mock("../../../lib/redis", () => ({
  redis: { set: vi.fn().mockResolvedValue("OK"), del: vi.fn().mockResolvedValue(1) },
}));
vi.mock("../../../config/env", () => ({
  env: {
    NODE_ENV: "test",
    STRIPE_SECRET_KEY: "k",
    STRIPE_WEBHOOK_SECRET: "w",
    APP_URL: "http://localhost",
  },
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/require-permission", () => ({
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/system-scope", () => ({
  systemScope: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../forecast", () => ({ computeSpendForecast: vi.fn() }));
vi.mock("../savings.service", () => ({ computeTenantSavings: vi.fn() }));
vi.mock("../entitlement-ledger.service", () => ({
  getEffectivePlan: vi.fn(),
  recordEntitlementEvent: m.recordEntitlementEvent,
}));
vi.mock("../entitlement-mapping", () => ({
  mapStripeSubscriptionUpdated: vi.fn(() => ({})),
  mapStripeSubscriptionDeleted: vi.fn(() => ({})),
  mapStripeChargeRefunded: vi.fn(() => ({})),
  resolveStripePricePlan: vi.fn(() => "MANUAL_REVIEW"),
}));
vi.mock("@ai-company-os/integrations", () => ({
  createCustomer: vi.fn(),
  createCheckoutSession: vi.fn(),
  createCustomerPortalSession: vi.fn(),
  getSubscription: vi.fn(),
  constructWebhookEvent: vi.fn(() => m.event.current),
}));

import { stripeWebhookRouter } from "../router";
import { idDigest } from "../log-digest";

const RAW_TENANT = "tenant-raw-stripe-4711";
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use("/webhooks", stripeWebhookRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  m.tenantFindFirst.mockResolvedValue({ id: RAW_TENANT });
  m.tenantUpdate.mockResolvedValue({});
  m.activityLogCreate.mockResolvedValue({});
  m.webhookCreate.mockResolvedValue({ count: 1 });
  m.webhookUpdate.mockResolvedValue({ count: 1 });
  m.recordEntitlementEvent.mockResolvedValue("INDIVIDUAL");
});

async function deliver(type: string, object: Record<string, unknown>): Promise<number> {
  m.event.current = { id: `evt_${type}`, type, livemode: false, data: { object } };
  const response = await fetch(`${baseUrl}/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "stripe-signature": "sig" },
    body: JSON.stringify({}),
  });
  return response.status;
}

function warnFieldsFor(messagePattern: RegExp): Record<string, unknown> {
  const call = m.logger.warn.mock.calls.find(([, message]) => messagePattern.test(String(message)));
  expect(call).toBeDefined();
  return call![0] as Record<string, unknown>;
}

function expectDigestOnly(fields: Record<string, unknown>) {
  expect(fields).not.toHaveProperty("tenantId");
  expect(JSON.stringify(m.logger.warn.mock.calls)).not.toContain(RAW_TENANT);
  expect(fields.tenantDigest).toBe(idDigest(RAW_TENANT));
}

describe("BRA-331: Stripe webhook logs carry a tenant digest, never the raw tenant id", () => {
  it("unknown or ambiguous price warning", async () => {
    const status = await deliver("customer.subscription.updated", {
      id: "sub_1",
      customer: "cus_1",
      status: "active",
      items: { data: [{ price: { id: "price_unknown" } }] },
    });
    expect(status).toBe(200);
    expectDigestOnly(warnFieldsFor(/unknown or ambiguous price/));
  });

  it("early cancellation warning", async () => {
    const status = await deliver("customer.subscription.deleted", {
      id: "sub_1",
      customer: "cus_1",
      current_period_end: Math.floor(Date.now() / 1000) + 86_400,
    });
    expect(status).toBe(200);
    expectDigestOnly(warnFieldsFor(/cancelled before paid period ended/));
  });

  it("payment failed warning", async () => {
    const status = await deliver("invoice.payment_failed", { id: "in_1", customer: "cus_1" });
    expect(status).toBe(200);
    expectDigestOnly(warnFieldsFor(/Stripe payment failed/));
  });
});
