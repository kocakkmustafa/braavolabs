/** ONY-09: when the outbound rules refuse the Stripe read, the subscription view says so instead of "no subscription". */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it, vi } from "vitest";

const { getSubscription } = vi.hoisted(() => ({ getSubscription: vi.fn() }));
vi.mock("@ai-company-os/integrations", async original => ({ ...await original<typeof import("@ai-company-os/integrations")>(), getSubscription }));
vi.mock("../../../lib/db", () => ({
  prisma: { tenant: { findUnique: async () => ({ plan: "INDIVIDUAL", stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" }) } },
  tenantTx: vi.fn(),
}));
vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../config/env", async original => {
  const actual = await original<typeof import("../../../config/env")>();
  return { ...actual, env: { ...actual.env, STRIPE_SECRET_KEY: randomUUID(), STRIPE_WEBHOOK_SECRET: randomUUID() } };
});
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (req: { auth?: unknown }, _res: unknown, next: () => void) => { req.auth = { tenantId: "t1", userId: "u1", role: "MEMBER" }; next(); },
}));
vi.mock("../entitlement-ledger.service", async original => ({
  ...await original<typeof import("../entitlement-ledger.service")>(), getEffectivePlan: async () => "INDIVIDUAL",
}));

import { errorHandler } from "../../../middleware/error";
import { billingRouter } from "../router";

it("names a refusal, and still answers null for any other failed read", async () => {
  const app = express();
  app.use("/billing", express.json(), billingRouter, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const read = async () => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/billing/subscription`);
    return { status: res.status, body: await res.json() };
  };
  try {
    const refused = Object.assign(new Error("Destination denied by egress rules"), { name: "EgressDeniedError" });
    getSubscription.mockRejectedValueOnce(Object.assign(new Error("connection"), { type: "StripeConnectionError", detail: refused }));
    expect(await read()).toMatchObject({ status: 503, body: { code: "STRIPE_EGRESS_DENIED", error: expect.stringContaining("outbound destination rules") } });
    getSubscription.mockResolvedValueOnce(null);
    expect(await read()).toMatchObject({ status: 200, body: { subscription: null } });
    getSubscription.mockRejectedValueOnce(new Error("connection"));
    expect(await read()).toMatchObject({ status: 200, body: { subscription: null } });
  } finally {
    await new Promise<void>(done => { server.close(() => done()); });
  }
});
